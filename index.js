/**
 * Host half of the DeepSeek pet bundle.
 *
 * The pet itself is drawn by the Client module (`client.js`). This half adds
 * the authenticated OpenCode Go monitoring routes: the Client calls
 * `api/deepseek-pet/opencode/check` and `.../history`, and all network and
 * filesystem work happens here so the browser never needs CORS access or a
 * writable local directory.
 */
import { performCheck, performUsageCheck, readHistory, readStatus, normalizeWebOrigin, KEY_REF, UsageInputError } from './monitor.js'; // 监控实现、额度查询、凭据引用与参数错误类型
import { collectTokenUsage } from './token-usage.js'; // 会话日志里的 Token 用量聚合
import { analyzeQuota } from './quota-forecast.js'; // OpenCode 额度节奏分析与预估

export const inject = ['connection', 'credentials']; // 认证路由与只读凭据服务

const CHECK_PATH = '/api/deepseek-pet/opencode/check'; // 检查路由绝对路径
const HISTORY_PATH = '/api/deepseek-pet/opencode/history'; // 历史路由绝对路径
const STATUS_PATH = '/api/deepseek-pet/opencode/status'; // 当前状态路由绝对路径
const USAGE_PATH = '/api/deepseek-pet/opencode/usage'; // OpenCode Go 剩余额度路由绝对路径
const TOKEN_USAGE_PATH = '/api/deepseek-pet/tokens/usage'; // Token 用量统计路由绝对路径
const OPENCODE_ANALYSIS_PATH = '/api/deepseek-pet/opencode/analysis'; // OpenCode 额度节奏分析路由绝对路径
const MAX_KEY_LENGTH = 4096; // 限制请求体里的 Key 长度

function jsonResponse(body, status = 200) { // 统一的 JSON 响应
  return new Response(JSON.stringify(body), { // 序列化响应体
    status, // HTTP 状态
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, // 禁止缓存
  }); // 返回响应
} // 结束 JSON 响应

function errorResponse(error, status) { // 统一的错误响应
  return jsonResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }, status); // 返回错误文本
} // 结束错误响应

export function apply(ctx) { // 注册监控路由
  const credentials = ctx.credentials; // 凭据服务
  // 会话查询服务不写进 inject：万一宿主没挂载这个服务，也只是用量面板不可用，桌宠本身照常工作。
  const readSessionQuery = () => (typeof ctx.get === 'function' ? ctx.get('sessionQuery') : ctx.sessionQuery); // 延迟取会话查询服务
  const routes = ctx.connection.fetch; // Host 认证路由注册表
  const sessionActivity = new Map(); // 会话 id 到最近一次事件时间：用量统计据此跳过很久没动静的会话，不必每次重放全部日志
  try { // 宿主没有会话事件通道时只是退化成全量扫描，不影响结果
    ctx.effect(() => ctx.on('session/event', (session, event) => { // 订阅所有会话事件，只记时间
      const id = session?.id; // 会话 id
      const time = event?.time; // 事件时间戳
      if (typeof id !== 'string' || typeof time !== 'number' || !Number.isFinite(time)) return; // 脏数据直接跳过
      if (time > (sessionActivity.get(id) ?? 0)) sessionActivity.set(id, time); // 只往前推进，乱序事件不会把时间改小
    }), 'deepseek-pet: session activity'); // 交给插件生命周期统一注销
  } catch (error) { /* 没有事件通道就退化成全量扫描 */ }
  const createQueue = () => { // 每条队列只串行化会写同一类文件的任务，互不阻塞
    let tail = Promise.resolve(); // 上一条任务的收尾
    return (task) => { // 把任务接入这条串行队列
      const run = tail.then(task, task); // 前一条任务结束后再执行
      tail = run.then(() => undefined, () => undefined); // 吞掉错误以保持队列
      return run; // 返回本次结果
    }; // 结束队列包装
  }; // 结束队列构造
  const enqueueCheck = createQueue(); // 模型检查会读写快照并算差异，必须独占快照目录
  const enqueueUsage = createQueue(); // 额度查询会追加 usage.json 历史，必须独占该文件
  const resolveKey = async () => { // 读取已保存的 OpenCode Key
    const resolved = await credentials.resolve(KEY_REF); // 从凭据服务读取
    return typeof resolved?.value === 'string' ? resolved.value : ''; // 返回非空字符串
  }; // 结束 Key 读取
  const storeKey = async (value) => { // 保存非空 Key
    const trimmed = typeof value === 'string' ? value.trim() : ''; // 去掉两侧空格
    if (trimmed.length > 0) await credentials.set(KEY_REF, trimmed); // 写入只读凭据
  }; // 结束 Key 保存
  const readBody = async (request) => { // 读取 JSON 请求体
    if (request.method !== 'POST') return {}; // 非 POST 视为空
    try { // 解析请求体
      const body = await request.json(); // 读取 JSON
      return body !== null && typeof body === 'object' ? body : {}; // 只接受对象
    } catch (error) { // 空或非法 JSON
      return {}; // 按空对象处理
    } // 结束异常
  }; // 结束请求体读取

  routes.register({ // 检查路由
    path: CHECK_PATH, // 绝对注册路径
    methods: ['POST'], // 只接受 POST
    requestBody: 'buffered', // 缓冲读取请求体
    fetch: async (request) => { // 处理一次检查
      try { // 统一捕获失败
        const body = await readBody(request); // 读取请求体
        const provided = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''; // 提取请求中的 Key
        if (provided.length > MAX_KEY_LENGTH) return errorResponse(new Error('API Key 过长'), 400); // 拒绝超长 Key
        await storeKey(provided); // 保存非空 Key
        const apiKey = provided.length > 0 ? provided : await resolveKey(); // 本次使用的 Key
        const result = await enqueueCheck(() => performCheck({ apiKey, signal: request.signal })); // 只与其它检查串行，不阻塞额度与分析
        return jsonResponse({ ...result, hasKey: apiKey.length > 0 }); // 返回结果与 Key 状态
      } catch (error) { // 检查失败
        return errorResponse(error, 502); // 以 502 返回原因
      } // 结束异常
    }, // 结束检查处理器
  }); // 结束检查路由

  routes.register({ // 历史路由
    path: HISTORY_PATH, // 绝对注册路径
    methods: ['GET'], // 只读
    requestBody: 'buffered', // 与注册协议保持一致
    fetch: async (request) => { // 处理历史读取
      try { // 统一捕获失败
        const url = new URL(request.url); // 解析查询参数
        const rawLimit = Number(url.searchParams.get('limit') ?? '20'); // 默认 20 条
        const limit = Number.isFinite(rawLimit) ? rawLimit : 20; // 非法值回退
        const checks = await readHistory(limit); // 读取最近记录
        const apiKey = await resolveKey(); // 查询 Key 状态
        return jsonResponse({ ok: true, hasKey: apiKey.length > 0, checks }); // 返回历史
      } catch (error) { // 读取失败
        return errorResponse(error, 500); // 以 500 返回原因
      } // 结束异常
    }, // 结束历史处理器
  }); // 结束历史路由

  routes.register({ // 当前状态路由
    path: STATUS_PATH, // 绝对注册路径
    methods: ['GET'], // 只读
    requestBody: 'buffered', // 与注册协议保持一致
    fetch: async (request) => { // 处理状态读取
      try { // 统一捕获失败
        const status = await readStatus(); // 读取最近快照
        const apiKey = await resolveKey(); // 查询 Key 状态
        return jsonResponse({ ok: true, hasKey: apiKey.length > 0, status }); // 返回状态
      } catch (error) { // 读取失败
        return errorResponse(error, 500); // 以 500 返回原因
      } // 结束异常
    }, // 结束状态处理器
  }); // 结束状态路由

  routes.register({ // 剩余额度路由
    path: USAGE_PATH, // 绝对注册路径
    methods: ['POST'], // 用 POST 才能接收可选的 Key 与来源覆盖
    requestBody: 'buffered', // 缓冲读取请求体
    fetch: async (request) => { // 处理一次额度查询
      try { // 统一捕获失败
        const body = await readBody(request); // 读取请求体
        const provided = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''; // 提取请求中的 Key
        if (provided.length > MAX_KEY_LENGTH) return errorResponse(new Error('API Key 过长'), 400); // 拒绝超长 Key
        await storeKey(provided); // 保存非空 Key，与模型检查共用同一凭据
        const apiKey = provided.length > 0 ? provided : await resolveKey(); // 本次使用的 Key
        const usageUrl = typeof body.usageUrl === 'string' ? body.usageUrl.trim() : ''; // 自定义用量来源
        const fallbackUrl = typeof body.fallbackUrl === 'string' ? body.fallbackUrl.trim() : ''; // 备用用量来源
        const rawOrgId = typeof body.orgId === 'string' ? body.orgId.trim() : ''; // 团队工作区 id
        const orgId = /^[A-Za-z0-9_-]{1,64}$/.test(rawOrgId) ? rawOrgId : ''; // 只接受安全的组织 id
        if (usageUrl.length > MAX_KEY_LENGTH || fallbackUrl.length > MAX_KEY_LENGTH) return errorResponse(new Error('接口地址过长'), 400); // 限制地址长度
        for (const candidate of [usageUrl, fallbackUrl]) { // 逐个校验地址
          if (candidate.length === 0) continue; // 未填写就跳过
          normalizeWebOrigin(candidate); // 非法地址直接抛 400
        } // 结束地址校验
        const result = await enqueueUsage(() => performUsageCheck({ apiKey, explicitKey: provided.length > 0, signal: request.signal, usageUrl, fallbackUrl, orgId })); // 只与其它额度查询串行，并告知这次 Key 是用户现填的还是读取的
        return jsonResponse({ ok: true, ...result }); // 返回三窗口额度与来源
      } catch (error) { // 查询失败
        const status = error instanceof UsageInputError ? 400 : 502; // 参数问题用 400，上游故障用 502
        return errorResponse(error, status); // 返回可读原因
      } // 结束异常
    }, // 结束额度处理器
  }); // 结束剩余额度路由

  routes.register({ // Token 用量路由
    path: TOKEN_USAGE_PATH, // 绝对注册路径
    methods: ['GET'], // 只读
    requestBody: 'buffered', // 与注册协议保持一致
    fetch: async (request) => { // 处理一次用量统计
      try { // 统一捕获失败
        const sessionQuery = readSessionQuery(); // 取会话查询服务
        if (sessionQuery === undefined) return errorResponse(new Error('当前 Harness 没有启用会话查询服务'), 501); // 没有数据源就直说
        const url = new URL(request.url); // 解析查询参数
        const rawTimeZone = url.searchParams.get('timeZone') ?? ''; // 客户端所在时区
        const timeZone = /^[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+){0,2}$/.test(rawTimeZone) ? rawTimeZone : 'Asia/Shanghai'; // 只接受形状安全的时区名
        const force = url.searchParams.get('force') === '1'; // 是否强制重算，跳过缓存
        const vendor = (url.searchParams.get('vendor') ?? '').slice(0, 128); // 可选：只统计某个供应商
        const model = (url.searchParams.get('model') ?? '').slice(0, 128); // 可选：只统计某个模型
        const period = (url.searchParams.get('period') ?? '').slice(0, 16); // 可选：只算某个周期，气泡只取本日时用
        const result = await collectTokenUsage(sessionQuery, { timeZone, force, vendor, model, period, lastActivity: sessionActivity }); // 聚合会话日志里的用量，带上活动时间表以跳过冷会话，并把周期下传只算需要的部分
        const trimmed = period.length > 0 && result.periods[period] !== undefined ? { ...result, periods: { [period]: result.periods[period] } } : result; // 只保留指定周期，省掉没用到的序列
        return jsonResponse({ ok: true, ...trimmed }); // 返回统计结果
      } catch (error) { // 统计失败
        return errorResponse(error, 500); // 以 500 返回原因
      } // 结束异常
    }, // 结束用量处理器
  }); // 结束 Token 用量路由

  routes.register({ // OpenCode 额度节奏分析路由
    path: OPENCODE_ANALYSIS_PATH, // 绝对注册路径
    methods: ['GET'], // 只读：读读数历史与本地会话日志，不主动请求上游
    requestBody: 'buffered', // 与注册协议保持一致
    fetch: async (request) => { // 处理一次节奏分析
      try { // 统一捕获失败
        const sessionQuery = readSessionQuery(); // 取会话查询服务
        if (sessionQuery === undefined) return errorResponse(new Error('当前 Harness 没有启用会话查询服务'), 501); // 没有数据源就直说
        const url = new URL(request.url); // 解析查询参数
        const rawTimeZone = url.searchParams.get('timeZone') ?? ''; // 客户端所在时区
        const timeZone = /^[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+){0,2}$/.test(rawTimeZone) ? rawTimeZone : 'Asia/Shanghai'; // 只接受形状安全的时区名
        const force = url.searchParams.get('force') === '1'; // 是否跳过会话日志缓存
        const vendor = (url.searchParams.get('vendor') ?? '').slice(0, 128); // 供应商筛选
        const model = (url.searchParams.get('model') ?? '').slice(0, 128); // 模型筛选
        const result = await analyzeQuota(sessionQuery, { timeZone, force, vendor, model, lastActivity: sessionActivity }); // 只读快照与额度缓存（都靠原子替换落盘），不再排网络检查的队
        return jsonResponse({ ok: true, ...result }); // 返回预估结果
      } catch (error) { // 分析失败
        return errorResponse(error, 500); // 以 500 返回原因
      } // 结束异常
    }, // 结束分析处理器
  }); // 结束额度节奏分析路由
} // 结束 apply
