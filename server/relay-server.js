import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, rm, stat } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import {
  contentDisposition,
  decodeUploadFileName,
  deriveUploadText,
  digestName,
  isLoopbackHost,
  isWeakRoomId,
  canWriteErrorResponse,
  limitUploadName,
  normalizeIsoDate,
  sanitizeMimeType,
  sanitizeRoomId,
  truncateUtf8
} from './relay-utils.js'
import {
  ALLOWED_ORIGINS, HOST, MAX_FILE_BYTES, MAX_ROOMS, MAX_ROOM_BYTES_PER_WINDOW, MAX_TEXT_BYTES,
  MAX_UPLOAD_BYTES_PER_WINDOW, MAX_UPLOAD_NAME_BYTES, PORT, PREVIEW_TEXT_CHARS, RELAY_TOKEN,
  ROOM_CLEANUP_INTERVAL_MS, RATE_LIMIT_WINDOW_MS, SSE_MAX_BUFFERED_BYTES, STREAM_TICKET_TTL_MS
} from './relay-config.js'
import {
  HttpError, auditLog, corsHeaders, isAuthorized, isPublicUpload,
  isRateLimited, isStreamTicketAuthorized, isUploadBytesExceeded, nowIso, relayUrl,
  rateBuckets, readBody, roomByteBuckets, sendSseHeaders, streamTickets,
  uploadByteBuckets, writeJson, writeSseFrame
} from './relay-http.js'
import {
  cleanupRooms, closeReceiver, createRoom, destroyRoom, dispatchEvent, getRoom,
  persistRoomMetadata, persistUpload, reserveStorageQuota, reserveUploadSlot,
  restoreRooms, roomSnapshot, rooms, uploadSummary
} from './relay-state.js'

// Relay 主服务：只做**编排** —— 路由分发 + 各 handler + 定时器 + 监听。
// 配置在 relay-config.js；HTTP 原语与准入在 relay-http.js；房间状态与资源记账在 relay-state.js。
// 改动前请先确认逻辑属于哪一层，不要重新把状态或原语塞回本文件。

/**
 * 取出「已落盘」上传的存储路径。
 *
 * `Upload.storagePath` 在类型上是**可选**的（上传对象刚构造时尚未落盘），但能走到下载与
 * 销毁清理的 upload 只可能来自 `persistUpload` 成功返回 —— 那时它必已赋值。这里把这条
 * 契约显式化：对外返回 `string`，同时保留一条运行时守卫（真为空说明不变量被破坏了，
 * 不该继续拿 `undefined` 去 `readFile` / `rm`）。
 *
 * @param {import('./relay-state.js').Upload} upload
 * @returns {string}
 */
function requireStoragePath(upload) {
  if (!upload.storagePath) {
    throw new Error('Upload has no storage path')
  }
  return upload.storagePath
}

/**
 * 把「未包装的运行时异常」映射到语义正确的 HTTP 状态码。
 *
 * `HttpError` 在调用处已单独处理；这里只兜住漏网的错误，而它们**绝大多数是服务端故障**：
 * 落盘写失败、按需读正文时文件已不在磁盘、权限/空间不足、内部不变量被破坏。过去统统回 400，
 * 会把运维故障伪装成客户端错误 —— 分类错误直接把排查带偏（客户端还会朝"重试提交"的方向走，
 * 而真正坏的是磁盘）。细节仍只进审计日志，绝不外泄给客户端。
 *
 * @param {unknown} error
 * @returns {number}
 */
function statusForServerFault(error) {
  const code = error instanceof Error ? /** @type {NodeJS.ErrnoException} */ (error).code : undefined
  // ENOENT/目录类型不符：元数据还在、正文已不在磁盘 → 资源确实取不到，404 比 400 准确
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return 404
  // 容量/配额类磁盘错误：存储不足，507 贴合本服务的配额语义
  if (code === 'ENOSPC' || code === 'EDQUOT') return 507
  // 文件描述符耗尽等瞬时过载 → 503 提示客户端稍后重试
  if (code === 'EMFILE' || code === 'ENFILE') return 503
  return 500
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {Buffer} bodyBuffer 请求体原始字节
 * @param {import('node:http').IncomingHttpHeaders} headers
 * @param {URLSearchParams} query
 * @returns {{
 *   name: string, mimeType: string, lastModified: string,
 *   bytes: Buffer, text: string | null, textTruncatedByClient: boolean
 * }}
 */
function parseUploadMetadata(req, bodyBuffer, headers, query) {
  // 是否按 JSON 信封解析，只取决于显式头 X-Relay-Envelope: 1。
  // 过去仅凭 Content-Type: application/json 判断，会把正文本身就是 JSON 的文件（如 .json/.ipynb）
  // 误当成信封，最终报 400 Missing file content。
  const isEnvelope = String(req.headers['x-relay-envelope'] ?? '') === '1'

  if (isEnvelope) {
    let raw
    try {
      raw = bodyBuffer.length ? JSON.parse(bodyBuffer.toString('utf8')) : {}
    } catch {
      throw new HttpError(400, 'Invalid JSON body')
    }

    if (raw === null || typeof raw !== 'object') {
      // 例如正文恰为 `null`/标量：`raw.name` 会抛 TypeError，应归为 400 而非 500
      throw new HttpError(400, 'Invalid JSON body')
    }

    const fileName = typeof raw.name === 'string'
      ? raw.name
      : typeof raw.fileName === 'string'
        ? raw.fileName
        : null
    if (!fileName) {
      throw new HttpError(400, 'Missing file name')
    }

    const lastModified = raw.lastModified ?? nowIso()
    const safeMimeType = sanitizeMimeType(raw.mimeType ?? 'text/plain')
    const text = typeof raw.text === 'string' ? raw.text : typeof raw.contentText === 'string' ? raw.contentText : null
    const contentBase64 = typeof raw.contentBase64 === 'string'
      ? raw.contentBase64
      : text !== null
        ? Buffer.from(text, 'utf8').toString('base64')
        : typeof raw.content === 'string'
          ? Buffer.from(raw.content, 'utf8').toString('base64')
          : null

    // 用 typeof 判存在：0 字节文件的 contentBase64 是空串，不能当「缺失」拒绝
    if (typeof contentBase64 !== 'string') {
      throw new HttpError(400, 'Missing file content')
    }

    // 只解码这一次：size 与落盘都复用这个 Buffer。
    // 从前 handleUpload 为读 `.length` 解一遍、persistUpload 又解一遍，三份与文件等大的 Buffer 并存。
    const bytes = Buffer.from(contentBase64, 'base64')
    const safeName = limitUploadName(fileName, MAX_UPLOAD_NAME_BYTES).name
    return {
      name: safeName,
      mimeType: safeMimeType,
      lastModified: normalizeIsoDate(lastModified, nowIso()),
      bytes,
      // 信封里显式带了 text / contentText 就用它（第三方客户端可能送来服务端解不出的正文），
      // 否则就地推导 —— docx 的提取已移到服务端，客户端不再有「必须随请求送达的带外正文」。
      text: text ?? deriveUploadText(bytes, safeMimeType, safeName),
      // 客户端按 256KB 截断过提取正文时上报（服务端只知道自己那 1MB 的截断）
      textTruncatedByClient: raw.textTruncatedByClient === true
    }
  }

  // 裸 body 分支：正文即请求体，元信息放在头或查询参数里（curl 等非浏览器客户端）。
  //
  // **查询串优先于请求头**。`?name=` 是唯一无歧义的通道：URLSearchParams 完成百分号解码，
  // 且浏览器也构造得出；头通道受 ISO-8859-1 约束，只能靠 latin1 直传或百分号编码绕行。
  // 这一顺序还有一层实用价值：文件名里**本来就含** `%XX` 时（如 `note%20f.md`），
  // 头通道无法表达「这是字面量」，而 `?name=note%2520f.md` 可以精确指定。
  const queryName = query.get('name')
  const fileName = typeof queryName === 'string' && queryName.length > 0
    ? queryName
    : decodeUploadFileName(headers['x-relay-filename'])
  if (!fileName) {
    throw new HttpError(400, 'Missing file name')
  }

  const safeMimeType = sanitizeMimeType(headers['x-relay-mime-type'] ?? 'application/octet-stream')
  const safeName = limitUploadName(fileName, MAX_UPLOAD_NAME_BYTES).name

  return {
    name: safeName,
    mimeType: safeMimeType,
    lastModified: normalizeIsoDate(headers['x-relay-last-modified'], nowIso()),
    // 请求体**本身就是**文件字节 —— 原样复用这个 Buffer 去量长度与落盘，全程不做 base64。
    // 从前这里 `toString('base64')` 造一个 13.33MB 字符串（只为填进 201 响应），
    // 调用方再把它解回 Buffer 量长度、解第三遍落盘 —— 纯属白造，且是这条通道的主要内存开销。
    bytes: bodyBuffer,
    // docx 也走这条通道：正文由服务端从刚收到的字节里解（`deriveUploadText`），
    // 于是「提取正文」不再是把 docx 赶进 JSON 信封的理由。
    text: deriveUploadText(bodyBuffer, safeMimeType, safeName),
    // 裸 body 路径没有「客户端提取正文」这一步，自然也没有客户端截断
    textTruncatedByClient: false
  }
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @returns {Promise<void>}
 */
async function handleCreateRoom(req, res) {
  const body = await readBody(req)
  let requestedId = null

  if (body.length > 0) {
    try {
      const parsed = JSON.parse(body.toString('utf8'))
      requestedId = sanitizeRoomId(parsed.roomId ?? parsed.id)
    } catch {
      // 客户端提交了非法 JSON：是 400（客户端错误），不能被顶层按服务端故障归类成 500
      throw new HttpError(400, 'Invalid JSON body')
    }
  }

  // 建房上限：房间只在内存里，而建房是持凭据方唯一能持续新增内存对象的入口。
  // 已存在的房间不算新增 —— 重进自己那个房间不该被上限拦住。
  if (!(requestedId && getRoom(requestedId)) && rooms.size >= MAX_ROOMS) {
    auditLog('room_limit_reached', { rooms: rooms.size, limit: MAX_ROOMS, ip: req.socket.remoteAddress })
    throw new HttpError(429, `Room count limit reached (limit ${MAX_ROOMS})`)
  }

  const room = createRoom(requestedId ?? undefined)
  if (room.created) {
    dispatchEvent(room.room, 'room.created', {
      roomId: room.room.id,
      createdAt: room.room.createdAt
    })
    auditLog('room_created', { roomId: room.room.id, ip: req.socket.remoteAddress })
    // 发送方公开写模型下房间 ID 即能力凭据；自定义弱 ID 只告警不阻断（班级可能确有命名约定）
    if (isWeakRoomId(room.room.id)) {
      auditLog('weak_room_id', { roomId: room.room.id, ip: req.socket.remoteAddress })
    }
  }

  return writeJson(res, 201, {
    roomId: room.room.id,
    createdAt: room.room.createdAt,
    // 「房间号偏弱」的判定权威在服务端：前端据此提示，无需自己复刻一份弱名清单
    weakRoomId: isWeakRoomId(room.room.id),
    // 这些地址默认是**相对路径**，由客户端按自己配置的 Relay 地址解析。
    // 服务端绝不从 Host / x-forwarded-* 推断自身对外地址（见 relay-http.js 的 relayUrl / F-001）。
    streamUrl: relayUrl(`/api/rooms/${room.room.id}/events`),
    streamTicketUrl: relayUrl(`/api/rooms/${room.room.id}/stream-ticket`),
    uploadUrl: relayUrl(`/api/rooms/${room.room.id}/uploads`),
    stateUrl: relayUrl(`/api/rooms/${room.room.id}`)
  }, corsHeaders(req))
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('./relay-state.js').Room} room
 * @param {URLSearchParams} query
 * @returns {Promise<void>}
 */
async function handleUpload(req, res, room, query) {
  const headers = corsHeaders(req)
  const body = await readBody(req)
  const metadata = parseUploadMetadata(req, body, req.headers, query)
  // 直接取字节数。从前是 `Buffer.from(metadata.contentBase64, 'base64').length` ——
  // 把整个文件解一遍只为读一个 `.length`，解出来的 Buffer 立刻成为垃圾。
  const size = metadata.bytes.length

  if (size > MAX_FILE_BYTES) {
    throw new HttpError(413, `File exceeds size limit (${MAX_FILE_BYTES} bytes)`)
  }

  if (isUploadBytesExceeded(req, room.id, body.length)) {
    throw new HttpError(429, `Upload rate exceeded (limit ${MAX_UPLOAD_BYTES_PER_WINDOW} bytes per IP / ${MAX_ROOM_BYTES_PER_WINDOW} bytes per room per window)`)
  }

  // 正文只用于预览/展示，按 UTF-8 边界截断，避免第三方客户端塞入超大正文撑爆内存
  const textField = metadata.text === null ? null : truncateUtf8(metadata.text, MAX_TEXT_BYTES)

  // 元数据也要计入配额：`name` / `mimeType` / `lastModified` / `text` 都会常驻内存，
  // 并进入房间快照与 SSE 帧。过去只按 contentBase64 计费，0 字节文件带数 MB 文件名
  // 就能以 storedBytes=0 通过全部配额检查。
  const metadataBytes = Buffer.byteLength(metadata.name, 'utf8')
    + Buffer.byteLength(metadata.mimeType, 'utf8')
    + Buffer.byteLength(metadata.lastModified, 'utf8')
    + (textField ? Buffer.byteLength(textField.text, 'utf8') : 0)
  const quotaBytes = size + metadataBytes

  // —— 两处原子预留，都必须在任何 await 之前同步完成 ——
  // 条数与字节是两类独立资源，历史上各自被并发绕过过一次（字节 8.39×、条数 10×）。
  const releaseSlot = reserveUploadSlot(room)
  let releaseQuota

  try {
    releaseQuota = reserveStorageQuota(room, quotaBytes)
  } catch (error) {
    releaseSlot()
    throw error
  }

  // 注意：`upload` 对象上**不放**正文 —— 正文只作为落盘入参传一次，内存里不常驻副本。
  // 从前它在对象上「赋值 → 落盘后置 null → 响应前又从 metadata 塞回」，字段在三态之间来回抖。
  /** @type {import('./relay-state.js').Upload} */
  const upload = {
    id: randomUUID(),
    roomId: room.id,
    name: metadata.name,
    mimeType: metadata.mimeType,
    lastModified: metadata.lastModified,
    uploadedAt: nowIso(),
    size,
    /** 该条上传占用配额的字节数（正文 + 元数据 + 保留文本），回收时按此值扣减 */
    quotaBytes,
    text: textField ? textField.text : null,
    // 两端任一发生截断都要告诉接收端，否则用户以为看到的就是全文
    textTruncated: Boolean(textField?.truncated) || metadata.textTruncatedByClient,
    previewText: textField ? textField.text.slice(0, PREVIEW_TEXT_CHARS) : null
  }

  try {
    await persistUpload(upload, metadata.bytes)
  } catch (error) {
    // 落盘失败必须退回预占的配额与槽位，否则房间会被永久"占额"
    releaseQuota()
    releaseSlot()
    throw error
  }

  // 落盘期间房间可能已被销毁（绝对上限到期，或收到 DELETE）。
  // 此时必须把刚写下的文件删掉并回滚配额，并明确告知调用方 —— 绝不能返回 201 让
  // 发送方以为成功，而接收端永远收不到（静默丢件）。
  if (room.destroyed || !rooms.has(room.id)) {
    try {
      await rm(requireStoragePath(upload), { force: true })
    } catch (error) {
      auditLog('orphan_file_cleanup_failed', {
        roomId: room.id,
        message: error instanceof Error ? error.message : String(error)
      })
    }
    releaseQuota()
    releaseSlot()
    throw new HttpError(410, 'Room was deleted while the upload was in flight')
  }

  room.uploads.set(upload.id, upload)
  releaseSlot()
  room.stats.uploads += 1
  room.updatedAt = upload.uploadedAt
  room.lastActivity = Date.now()

  // 房间元数据落盘（每房间串行 + 临时文件 rename 原子替换），让这条作业在重启后依然可见。
  // 等待它只为缩小「已 ack 但未记录」的窗口；它**从不抛错**（失败只记日志），
  // 因此这里不会把一次已经成功的上传变成 500。
  //
  // 已销毁的房间不再写：否则会把刚被 `rm` 掉的目录重新创建出来，让它下次启动时
  // 「复活」成一个空房间。仍有极小的竞态窗口（销毁发生在写入途中）—— 那时的结果是
  // 一个没有作业的空房间，会被存活上限在下一轮清理中删除，不会造成数据错乱。
  if (!room.destroyed) {
    await persistRoomMetadata(room)
  }

  // 不记原始文件名：作业名普遍是「学号+姓名」，那是 PII；摘要 + 长度既够归并排查，又不落个人信息。
  // （同时也避免了超长文件名把审计日志放大到 MB 级）
  auditLog('upload_created', {
    roomId: room.id,
    nameLength: upload.name.length,
    nameDigest: digestName(upload.name),
    size,
    // `size` 是解码后的文件字节数，`bodyBytes` 是请求体实际传输的字节数。
    // 两者在裸 body 通道下相等，在 JSON 信封下 bodyBytes ≈ size × 4/3 ——
    // 把它们并排记下来，线上「传输是否还有 base64 膨胀」就是可观测的，而不是只能靠推断。
    bodyBytes: body.length
  })

  // 201 与 SSE 广播的内容口径一致：**都只带元信息**。
  //
  // 从前 201 里塞的是完整 base64（注释写的是「发送方自检用」），实测代价：10MB 上传的往返
  // 是上行 10.49MB + 下行 13.98MB = 24.47MB —— **响应比请求还大**，而发送方刚把这些字节发上去，
  // 回显只是让它再下载一遍。文本类文件还有第二层：摘要的 `contentText` 最多 1MB，
  // 于是一份 8.5MB 的 .md 仍会换回 1.05MB 的响应（e2e 实测发现）。
  // 需要正文的一方只有接收端，它走 details 端点（须凭据）—— 那才是唯一的正文出口。
  //
  // 两份摘要**刻意分开构造**：广播那份可能被存进离线队列等待重放，
  // 与响应共用同一对象会让「将来谁给响应加个字段」顺着重放漏出去。
  const event = dispatchEvent(room, 'upload.created', {
    roomId: room.id,
    upload: uploadSummary(upload, { includeContent: false }),
    downloadUrl: relayUrl(`/api/rooms/${room.id}/uploads/${upload.id}`)
  })

  return writeJson(res, 201, {
    upload: uploadSummary(upload, { includeContent: false }),
    eventId: event.id
  }, headers)
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('./relay-state.js').Room} room
 * @param {string} uploadId
 * @param {URLSearchParams} query
 * @returns {Promise<void>}
 */
async function handleDownload(req, res, room, uploadId, query) {
  const headers = corsHeaders(req)
  const upload = room.uploads.get(uploadId)
  if (!upload) {
    return writeJson(res, 404, { error: 'Upload not found' }, headers)
  }

  const download = query.get('download')
  if (download === '1') {
    // 流式下载：旧写法 readFile 把整份文件读进内存，N 个并发下载就是 N×文件体积。
    // 先 stat 拿 Content-Length（此时尚未发头，ENOENT 仍能正确映射成 404），
    // 再 pipeline 直接把磁盘流接到响应上，内存占用降为常量。
    const storagePath = requireStoragePath(upload)
    const fileStat = await stat(storagePath)
    res.writeHead(200, {
      ...headers,
      'Content-Type': upload.mimeType,
      // 下载是附件语义：加 nosniff 防止浏览器把内容按上传者声明的类型嗅探渲染
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': contentDisposition(upload.name),
      'Content-Length': fileStat.size
    })
    await pipeline(createReadStream(storagePath), res)
    return
  }

  // 落盘后内存里不保留 base64 副本（见 handleUpload），这里从磁盘读回。
  // 这是全仓唯一一处**按需**产出整份文件 base64 的地方：上传路径既不解码也不编码
  // （见 parseUploadMetadata 的裸 body 分支），201 响应也不再回吐正文。
  // 另一处在 parseUploadMetadata 的信封 legacy 分支 —— 仅在客户端只给 `text`/`content`
  // 而未给 `contentBase64` 时触发，编的是那段文本，不是整份上传字节。
  const buffer = await readFile(requireStoragePath(upload))
  const summary = uploadSummary(upload)

  // 重启后 `upload.text` 为 null（正文不持久化，见 relay-state 的 room.json 约定）：
  // 就地用刚读出的这份字节推导。与上传路径共用 `deriveUploadText`，
  // 因此「重启前」与「重启后」拿到的正文口径完全一致（铁律 20）。
  if (summary.contentText === null) {
    summary.contentText = deriveUploadText(buffer, upload.mimeType, upload.name)
  }

  summary.contentBase64 = buffer.toString('base64')

  return writeJson(res, 200, { upload: summary }, headers)
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('./relay-state.js').Room} room
 * @returns {void}
 */
function handleEvents(req, res, room) {
  closeReceiver(room)

  // 顺序至关重要：heartbeat 与 close 监听都必须在任何可能抛错的写之前就位。
  // 旧写法把 req.on('close') 放在 sendSseHeaders / ready 帧 / 重放循环之后，
  // 任一步抛错都会让监听器永不注册 → heartbeat 定时器泄漏，且错误冒泡到顶层 catch。
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) {
      try {
        res.write(': heartbeat\n\n')
      } catch {
        // 连接已断；close 监听器会清掉定时器。此处不能再抛，否则定时回调里的
        // 未捕获异常会直接终止整个 relay 进程。
      }
    }
  }, 15000)

  req.on('close', () => {
    clearInterval(heartbeat)
    if (room.receiver?.res === res) {
      room.receiver = null
    }
  })

  sendSseHeaders(res, corsHeaders(req))

  room.receiver = { res, heartbeat }
  room.stats.receiverConnections += 1
  room.lastActivity = Date.now()
  auditLog('receiver_connected', { roomId: room.id })

  writeSseFrame(res, 'receiver.ready', {
    id: randomUUID(),
    type: 'receiver.ready',
    createdAt: nowIso(),
    data: {
      roomId: room.id,
      message: 'Receiver connected'
    }
  })

  // peek 语义：先写出成功再出队。旧写法先 shift() 再 write，写失败时事件已从
  // 有界队列永久消失；前端不做 Last-Event-ID 断点续传，那条作业通知就再也不会到达。
  while (room.queue.length > 0 && res.writable && res.writableLength <= SSE_MAX_BUFFERED_BYTES) {
    const event = room.queue[0]
    if (!event) break
    try {
      writeSseFrame(res, event.type, event)
    } catch (error) {
      auditLog('receiver_replay_failed', {
        roomId: room.id,
        message: error instanceof Error ? error.message : String(error)
      })
      // 事件留在队首，等下次重连重放；立刻断开连接避免继续向坏 socket 写
      closeReceiver(room)
      break
    }
    room.queue.shift()
    room.stats.eventsDelivered += 1
  }
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {string} roomId
 * @returns {Promise<void>}
 */
async function handleRoomDelete(req, res, roomId) {
  const room = getRoom(roomId)
  if (!room) {
    return writeJson(res, 404, { error: 'Room not found' }, corsHeaders(req))
  }

  const removed = await destroyRoom(room)
  auditLog('room_deleted', { roomId: room.id, dirRemoved: removed })

  // 即使磁盘目录没删干净，房间在服务端也已经不存在了 —— 对外仍报成功，
  // 否则调用方会以为删除失败而反复重试，反而放大问题。
  return writeJson(res, 200, {
    deleted: true,
    roomId: room.id,
    storageRemoved: removed
  }, corsHeaders(req))
}

const server = createServer(async (req, res) => {
  try {
    // 用固定基准解析请求行：只取 pathname 与查询串，**不采信 `Host`**。
    // 请求头不该参与任何服务端内部计算 —— 这里曾经用 Host 当基准，属同类隐患的同一来源。
    const url = new URL(req.url ?? '/', 'http://localhost')
    const pathname = url.pathname.replace(/\/+$/u, '') || '/'

    const cors = corsHeaders(req)

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        ...cors,
        'Access-Control-Max-Age': '86400'
      })
      res.end()
      return
    }

    // 速率限制：/api 请求按来源 IP 计数，超出上限返回 429
    if (pathname.startsWith('/api/') && isRateLimited(req)) {
      auditLog('rate_limited', { ip: req.socket.remoteAddress, path: pathname })
      writeJson(res, 429, { error: 'Too many requests' }, cors)
      return
    }

    if (req.method === 'GET' && pathname === '/') {
      writeJson(res, 200, {
        name: 'Coolector Relay Server',
        status: 'ok',
        routes: {
          createRoom: 'POST /api/rooms',
          roomState: 'GET /api/rooms/:roomId',
          receiverStream: 'GET /api/rooms/:roomId/events',
          streamTicket: 'POST /api/rooms/:roomId/stream-ticket',
          upload: 'POST /api/rooms/:roomId/uploads',
          uploadDetails: 'GET /api/rooms/:roomId/uploads/:uploadId',
          download: 'GET /api/rooms/:roomId/uploads/:uploadId?download=1',
          deleteRoom: 'DELETE /api/rooms/:roomId',
          healthz: 'GET /healthz'
        },
        authRequired: Boolean(RELAY_TOKEN)
        // 刻意不再暴露用量与上限：这两个数字对匿名访问者没有价值，
        // 却能帮他判断「服务有多少存量、离打满还有多远」。房间维度的用量在
        // 需鉴权的房间快照里照常可见（接收端面板的「存储用量」不受影响）。
      }, cors)
      return
    }

    if (req.method === 'GET' && pathname === '/healthz') {
      // 只回存活状态：健康检查只需要一个 200；房间数/uptime 属可被匿名收集的运营信息
      writeJson(res, 200, { status: 'ok' }, cors)
      return
    }

    // /api 下统一走鉴权，但有两类例外：
    // 1) 发送方公开写：POST /api/rooms/:roomId/uploads 不要求凭据 —— 发送方（学生）本就不该持有
    //    接收端管理密钥，房间 ID 本身就是不可猜的能力凭据；配合限流与体积上限控制滥用。
    // 2) SSE 一次性票据：EventSource 无法自定义请求头，用短时效票据替代长期 token。
    if (pathname.startsWith('/api/') && !isAuthorized(req) && !isStreamTicketAuthorized(req, pathname) && !isPublicUpload(req, pathname)) {
      auditLog('auth_failed', { method: req.method, path: pathname, ip: req.socket.remoteAddress })
      writeJson(res, 401, { error: 'Unauthorized' }, cors)
      return
    }

    if (req.method === 'POST' && pathname === '/api/rooms') {
      await handleCreateRoom(req, res)
      return
    }

    const roomMatch = pathname.match(/^\/api\/rooms\/([^/]+)(?:\/(events|uploads|stream-ticket)(?:\/([^/]+))?)?$/u)
    if (!roomMatch) {
      writeJson(res, 404, { error: 'Not found' }, cors)
      return
    }

    const [, roomIdRaw, subresource, subresourceId] = roomMatch
    const roomId = sanitizeRoomId(roomIdRaw)
    if (!roomId) {
      writeJson(res, 400, { error: 'Invalid room id' }, cors)
      return
    }

    // 房间必须由接收端（持凭据）先创建。取消「上传即建房」是因为：发送方落进一个
    // 没有接收端的房间等于进黑洞，且允许自造 ID 建房会让任何人无限占用内存与磁盘。
    const room = getRoom(roomId)
    if (!room) {
      writeJson(res, 404, { error: 'Room not found or expired' }, cors)
      return
    }

    if (req.method === 'GET' && !subresource) {
      writeJson(res, 200, roomSnapshot(room), cors)
      return
    }

    if (req.method === 'DELETE' && !subresource) {
      await handleRoomDelete(req, res, roomId)
      return
    }

    if (req.method === 'POST' && subresource === 'stream-ticket') {
      const ticket = streamTickets.issue(room.id)
      auditLog('stream_ticket_issued', { roomId: room.id, ip: req.socket.remoteAddress })
      writeJson(res, 201, { ticket, expiresInMs: STREAM_TICKET_TTL_MS }, cors)
      return
    }

    if (req.method === 'GET' && subresource === 'events') {
      handleEvents(req, res, room)
      return
    }

    if (req.method === 'POST' && subresource === 'uploads') {
      await handleUpload(req, res, room, url.searchParams)
      return
    }

    if (req.method === 'GET' && subresource === 'uploads' && subresourceId) {
      await handleDownload(req, res, room, subresourceId, url.searchParams)
      return
    }

    writeJson(res, 405, { error: 'Method not allowed' }, cors)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unexpected error'
    // 只记 pathname：完整 req.url 会带上 SSE 一次性票据（虽然在 URL 里，但没必要落进日志）
    auditLog('request_error', { path: String(req.url ?? '').split('?')[0], message })

    // SSE 等已发出响应头的路径若在中途抛错，绝不能再走下面的 writeJson ——
    // 再次 writeHead 会抛 ERR_HTTP_HEADERS_SENT，而它发生在 catch 内部无人接住，
    // 最终变成 unhandledRejection 让整个 relay 进程退出（远程 DoS）。
    if (!canWriteErrorResponse(res)) {
      res.destroy()
      return
    }

    // HttpError 的 message 由本服务自行构造，可安全回传给客户端（400/413/507 等）
    if (error instanceof HttpError) {
      writeJson(res, error.statusCode, { error: error.message }, corsHeaders(req))
      return
    }

    // 未包装的异常默认是**服务端故障**：按 errno code 归类到语义正确的状态码，
    // 而不是统统伪装成 400 客户端错误（细节只进上面那条审计日志，不外泄）
    const statusCode = statusForServerFault(error)
    const safeMessage = statusCode === 404 ? 'Resource not found' : 'Internal server error'
    writeJson(res, statusCode, { error: safeMessage }, corsHeaders(req))
  }
})

setInterval(() => {
  const now = Date.now()
  // 过期票据原先只在 issue() 时清理：签发后长期无连接时条目常驻内存。
  // 这里低频兜底清理，且 prune 内部不抛错，不会让定时任务变成未处理拒绝。
  streamTickets.prune()

  // 三个限流桶：按来源 IP 的请求计数、按来源 IP 的字节、按房间的字节
  for (const store of [rateBuckets, uploadByteBuckets, roomByteBuckets]) {
    for (const [key, bucket] of store) {
      if (bucket.resetAt <= now) store.delete(key)
    }
  }
}, RATE_LIMIT_WINDOW_MS).unref()

setInterval(() => {
  // 定时任务绝不允许抛未处理拒绝 —— 那会让整个 relay 进程退出
  cleanupRooms().catch((error) => {
    console.error(`[relay] 房间清理任务异常：${error instanceof Error ? error.message : error}`)
  })
}, ROOM_CLEANUP_INTERVAL_MS).unref()

// fail-closed：非回环监听且未配置 RELAY_TOKEN 时拒绝启动，防止公网裸奔
if (!RELAY_TOKEN && !isLoopbackHost(HOST)) {
  console.error('[relay] 拒绝启动：未设置 RELAY_TOKEN 时仅允许监听回环地址（127.0.0.1 / localhost / ::1）。')
  console.error(`[relay] 当前 HOST=${HOST}。请在 .env 设置 RELAY_TOKEN，或将 HOST 改为回环地址用于本地调试。`)
  process.exit(1)
}

// 未配置 CORS 白名单时明确告知，避免「前端请求全被浏览器拦掉」被误诊为服务端故障。
// 这是刻意的 fail-closed 默认值：公开写路径本就免凭据，默认放开跨源等于允许任意站点灌文件。
if (ALLOWED_ORIGINS.length === 0) {
  console.warn('[relay] 未配置 RELAY_ALLOWED_ORIGINS：不发送任何 CORS 头，跨源前端会被浏览器拦截。')
  console.warn('[relay] 同源部署无需配置；前后端不同源时请显式白名单，例：RELAY_ALLOWED_ORIGINS=https://app.example.com')
}

await restoreRooms()

/**
 * 把 `listen` 的 bind 失败翻译成**可操作的**提示。
 *
 * 不注册本处理器时，Node 会把 `'error'` 当未处理事件抛出、打印一屏堆栈后以 1 退出 ——
 * 其中最常遇到的一种（端口被上一次留存的进程占着）恰恰看不出「是谁占的、怎么放掉」，
 * 而 Windows 上孤儿进程是常态：编排器被强杀时 `server/start.js` 的进程树回收来不及执行。
 *
 * 退出码必须保持 1：`server/start.js` 依据子进程退出码决定是否连带停掉 web app，
 * 失败被标成 0 会让启动失败在 CI 与脚本里完全不可见。
 *
 * @param {Error} error
 * @returns {void}
 */
function reportListenFailure(error) {
  const code = /** @type {NodeJS.ErrnoException} */ (error).code ?? ''

  console.error(`[relay] 无法监听 ${HOST}:${PORT}（${code || error.message}）。`)

  if (code === 'EADDRINUSE') {
    console.error('[relay] 该端口已被占用 —— 通常是上一次启动留下的、未随终端一起退出的 relay 进程。')
    if (process.platform === 'win32') {
      console.error(`[relay] 定位占用者：netstat -ano | findstr :${PORT}`)
      console.error('[relay] 结束占用者：taskkill /PID <上面最后一列的 PID> /F')
    } else {
      console.error(`[relay] 定位占用者：lsof -i :${PORT}`)
      console.error('[relay] 结束占用者：kill <上面最后一列的 PID>')
    }
    console.error('[relay] 也可以改用别的端口：在 .env 里设置 PORT=<端口>。')
  } else if (code === 'EACCES') {
    console.error('[relay] 端口被拒绝绑定。监听 1024 以下的端口需要特权，请改用高位端口。')
  } else if (code === 'EADDRNOTAVAIL') {
    console.error(`[relay] ${HOST} 不是本机可绑定的地址。请检查 .env 里的 HOST（可用 0.0.0.0 监听全部网卡）。`)
  }

  process.exit(1)
}

server.on('error', reportListenFailure)

server.listen(PORT, HOST, () => {
  console.log(`Relay server listening on http://${HOST}:${PORT}`)
})
