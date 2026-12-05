// 与业务无关的 HTTP 传输原语与「请求准入」：错误类型、审计日志、CORS、鉴权、限流、读写。
// 本模块不持有房间状态，可被单测直接 import。

import { makeAuthorizer, makeClientIpResolver, makeCorsHeaders, makeTicketStore, sanitizeRoomId } from './relay-utils.js'
import {
  ALLOWED_ORIGINS, MAX_BODY_BYTES, MAX_ROOM_BYTES_PER_WINDOW, MAX_UPLOAD_BYTES_PER_WINDOW,
  PUBLIC_BASE_URL, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS, RELAY_TOKEN, STREAM_TICKET_TTL_MS,
  TRUSTED_PROXIES
} from './relay-config.js'

/** 限流分桶用的客户端 IP：只有可信代理后的请求才采信 X-Forwarded-For（见 relay-utils） */
const resolveClientIp = makeClientIpResolver(TRUSTED_PROXIES)

/** 按当前来源计算 CORS 响应头；来源不在白名单时返回空对象，浏览器会自行拦截 */
const corsHeaders = makeCorsHeaders(ALLOWED_ORIGINS)


/** 未配置 RELAY_TOKEN 时放行所有请求；配置后只接受 `Authorization: Bearer <token>`（?token= 已移除） */
const isAuthorized = makeAuthorizer(RELAY_TOKEN)


/** SSE 短时效一次性票据存储（避免长期 token 进 URL） */
const streamTickets = makeTicketStore({ ttlMs: STREAM_TICKET_TTL_MS })


function nowIso() {
  return new Date().toISOString()
}


/**
 * 带 HTTP 状态码的错误。携带状态码的错误其 message 视为「可安全回传给客户端」，
 * 未包装的异常一律脱敏为 400 Bad request 并只落审计日志。
 */
class HttpError extends Error {
  /**
   * @param {number} statusCode HTTP 状态码
   * @param {string} message 可安全回传给客户端的说明
   */
  constructor(statusCode, message) {
    super(message)
    this.name = 'HttpError'
    this.statusCode = statusCode
  }
}


/**
 * 结构化安全审计日志（房间/上传/鉴权失败/限流等关键事件）
 *
 * @param {string} event 事件名
 * @param {Record<string, unknown>} [details] 附加上下文（**不得含原始文件名**，见 digestName）
 */
function auditLog(event, details = {}) {
  console.log(`[relay][audit] ${JSON.stringify({ ts: nowIso(), event, ...details })}`)
}


/**
 * 构造对外可用的资源地址。
 *
 * **默认只返回相对路径**（如 `/api/rooms/<id>/uploads/<uid>`），由客户端按自己配置的
 * Relay 地址解析。这里刻意不接受 `req`：服务端不得从 `Host` / `x-forwarded-*` 推断自身的
 * 对外地址 —— 这些请求头完全由调用方控制，而接收端前端会自动**带着管理密钥**去拉取服务端
 * 返回的 URL。无凭据的发送方只要在普通上传请求里伪造 `Host: evil.example`，就能让接收端把
 * `RELAY_TOKEN` 发往攻击者域（F-001）。
 *
 * 需要绝对 URL 的部署（例如给 curl / 自定义集成消费）请显式配置 `RELAY_PUBLIC_BASE_URL`；
 * 那是唯一能产生绝对 URL 的来源，而它是运维配置而非请求输入，因此不可被外部左右。
 *
 * @param {string} path 以 `/` 开头的相对路径
 * @returns {string}
 */
function relayUrl(path) {
  return PUBLIC_BASE_URL ? `${PUBLIC_BASE_URL}${path}` : path
}


/**
 * /events 允许携带一次性票据代替长期 token；票据与房间绑定、用后即焚
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {string} pathname
 * @returns {boolean}
 */
function isStreamTicketAuthorized(req, pathname) {
  // 只有真正会建立 SSE 的 GET 才消费票据。其它方法（POST/PUT/…）在鉴权通过后
  // 会落到 405 路由，若在此烧票就是「票据被消费但连接未建立」——持票方只需一次
  // 无关请求就能让接收端随后的合法连接收到 401（定向 DoS）。
  if (req.method !== 'GET') return false

  const match = pathname.match(/^\/api\/rooms\/([^/]+)\/events$/u)
  if (!match) return false

  const roomId = sanitizeRoomId(match[1])
  if (!roomId) return false

  try {
    const url = new URL(req.url ?? '/', 'http://localhost')
    return streamTickets.consume(url.searchParams.get('ticket'), roomId)
  } catch {
    return false
  }
}


/**
 * 发送方公开写路径：仅 POST /api/rooms/:roomId/uploads 免凭据（房间 ID 即能力凭据）
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {string} pathname
 * @returns {boolean}
 */
function isPublicUpload(req, pathname) {
  return req.method === 'POST' && /^\/api\/rooms\/[^/]+\/uploads$/u.test(pathname)
}


/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} statusCode
 * @param {unknown} payload
 * @param {Record<string, string>} [headers]
 * @returns {void}
 */
function writeJson(res, statusCode, payload, headers = {}) {
  // 先编码成 Buffer：避免 string 被遍历两次（byteLength 一次、res.end 内部再编码一次）。
  const body = Buffer.from(JSON.stringify(payload, null, 2), 'utf8')
  res.writeHead(statusCode, {
    ...headers,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length
  })
  res.end(body)
}


/**
 * @param {import('node:http').ServerResponse} res
 * @param {string} eventName
 * @param {Record<string, unknown> & { id: string }} payload
 * @returns {void}
 */
function writeSseFrame(res, eventName, payload) {
  // 单帧一次 write：三次 write 在 TCP 层可能被拆成三个段，既增加 syscall 也让
  // 「写到一半抛错」留下半帧。合并后仍是完全相同的 SSE 线格式。
  res.write(`event: ${eventName}\nid: ${payload.id}\ndata: ${JSON.stringify(payload)}\n\n`)
}


/**
 * 读取请求体，超过 limit 抛 413。
 *
 * 超限时**不立即 destroy**：socket 被抢先销毁的话，客户端只会看到网络中断
 * （浏览器报 `Failed to fetch`）而拿不到 413 响应体。这里只停止累积、丢弃后续数据，
 * 让 Node 在响应写完后自行收尾连接。
 */
/**
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [limit]
 * @returns {Promise<Buffer>}
 */
function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = []
    let size = 0
    let exceeded = false

    req.on('data', (chunk) => {
      // 一旦超限就只丢弃、不再累加：既保住内存上限，也把完整响应留给客户端
      if (exceeded) return
      size += chunk.length

      if (size > limit) {
        exceeded = true
        reject(new HttpError(413, `Request body too large (limit ${limit} bytes)`))
        return
      }

      chunks.push(chunk)
    })

    req.on('end', () => {
      // 传入已知总长，避免 concat 内部再遍历一次 chunks 求和
      if (!exceeded) resolve(Buffer.concat(chunks, size))
    })
    req.on('error', (error) => {
      if (!exceeded) reject(error)
    })
  })
}


/**
 * @param {import('node:http').ServerResponse} res
 * @param {Record<string, string>} [headers]
 * @returns {void}
 */
function sendSseHeaders(res, headers = {}) {
  res.writeHead(200, {
    ...headers,
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  })
  res.flushHeaders?.()
}


/**
 * 公开写路径的「按字节」限流：与请求计数限流互补。
 * 请求计数限流挡不住「120 次 × 10MB」这种量级的配额消耗，字节限流才能直接约束它。
 *
 * **两个维度都要**：按来源 IP 挡单点滥用；按房间挡「多来源一起灌同一个房间」
 * （出口 IP 多变的滥用者），并保证单房间被灌爆不会牵连其它房间。
 */
/**
 * @param {import('node:http').IncomingMessage} req
 * @param {string} roomId
 * @param {number} size
 * @returns {boolean}
 */
function isUploadBytesExceeded(req, roomId, size) {
  // 先对两个维度**只读检查**，全部通过后再同步累加。
  // 旧写法在 IP 桶先扣、房间桶拒绝时直接 return —— 那次请求没有产生上传，
  // 却已在 IP 桶留下幽灵字节；NAT/反代下同一出口 IP 的其它房间会被连带 429。
  const checkIp = MAX_UPLOAD_BYTES_PER_WINDOW > 0
  const checkRoom = MAX_ROOM_BYTES_PER_WINDOW > 0

  /** @type {{ count: number, bytes: number, resetAt: number } | null} */
  let ipBucket = null
  /** @type {{ count: number, bytes: number, resetAt: number } | null} */
  let roomBucket = null

  if (checkIp) {
    ipBucket = takeBucket(uploadByteBuckets, resolveClientIp(req))
    if (ipBucket.bytes + size > MAX_UPLOAD_BYTES_PER_WINDOW) return true
  }

  if (checkRoom) {
    roomBucket = takeBucket(roomByteBuckets, roomId)
    if (roomBucket.bytes + size > MAX_ROOM_BYTES_PER_WINDOW) return true
  }

  // 两个检查都通过：无 await，扣减同样是原子的
  if (ipBucket) ipBucket.bytes += size
  if (roomBucket) roomBucket.bytes += size
  return false
}


const rateBuckets = new Map()

/** 上传字节限流的窗口桶 · 按来源 IP（见 isUploadBytesExceeded） */
const uploadByteBuckets = new Map()

/** 上传字节限流的窗口桶 · 按房间（见 isUploadBytesExceeded） */
const roomByteBuckets = new Map()


/**
 * 取出（必要时新建）某个键在当前限流窗口内的计数桶。
 * 三个限流器共用这一种桶形状，避免各写一遍「取桶 → 判过期 → 新建」。
 */
/**
 * @param {Map<string, { count: number, bytes: number, resetAt: number }>} store
 * @param {string} key
 * @returns {{ count: number, bytes: number, resetAt: number }}
 */
function takeBucket(store, key) {
  const now = Date.now()
  let bucket = store.get(key)

  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, bytes: 0, resetAt: now + RATE_LIMIT_WINDOW_MS }
    store.set(key, bucket)
  }

  return bucket
}


/**
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
function isRateLimited(req) {
  // 注意：限流一旦启用就一定计数，即使随后请求因其他原因被拒（fail-closed 方向）
  const bucket = takeBucket(rateBuckets, resolveClientIp(req))
  bucket.count += 1
  return bucket.count > RATE_LIMIT_MAX
}



export {
  corsHeaders,
  isAuthorized,
  streamTickets,
  nowIso,
  HttpError,
  auditLog,
  relayUrl,
  isStreamTicketAuthorized,
  isPublicUpload,
  writeJson,
  writeSseFrame,
  readBody,
  sendSseHeaders,
  isUploadBytesExceeded,
  rateBuckets,
  uploadByteBuckets,
  roomByteBuckets,
  isRateLimited
}
