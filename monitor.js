import { promises as fs } from 'node:fs'; // 文件系统操作
import path from 'node:path'; // 路径拼接
import os from 'node:os'; // 用户主目录

export const MODELS_URL = 'https://opencode.ai/zen/go/v1/models'; // OpenCode Go 实时模型端点
export const USAGE_URL = 'https://opencode.ai/zen/go/v1/usage'; // OpenCode Go 剩余额度端点，与桌面版同源
export const DOCS_URL = 'https://opencode.ai/docs/go/'; // 定价与月度配额文档
export const SNAPSHOT_VERSION = 1; // 快照格式版本
export const MAX_SNAPSHOTS = 50; // 本地最多保留的检查次数
export const KEY_REF = 'OPENCODE_GO_API_KEY'; // 凭据引用名

/** 用户填写接口地址时不合法或不被允许：调用方据此回 400，而不是当成上游故障。 */
export class UsageInputError extends Error { // 参数类错误带上类型，避免靠中文文案判断状态码
  constructor(message) { // 只接受一句可直接展示给用户的原因
    super(message); // 交给 Error 保存消息
    this.name = 'UsageInputError'; // 便于日志里一眼认出这是入参问题
  } // 结束构造
} // 结束错误类型

export const DEFAULT_PLANS = [ // 文档中的三档套餐
  { key: 'go', label: 'Go' }, // 基础套餐
  { key: 'goPlus', label: 'Go Plus' }, // 更高额度套餐
  { key: 'goTeams', label: 'Go Teams' }, // 团队套餐
]; // 结束套餐定义

export function snapshotDir() { // 返回快照目录
  const configured = process.env.DSH_HOME && process.env.DSH_HOME.trim().length > 0 ? process.env.DSH_HOME.trim() : ''; // 优先使用 DSH_HOME
  // 相对路径会随进程工作目录指到别处，写出来的快照下次就找不到了，因此只接受绝对路径
  const home = configured.length > 0 && path.isAbsolute(configured) ? configured : path.join(os.homedir(), '.dsh'); // 回退到 ~/.dsh
  return path.join(path.resolve(home), 'opencode-go-models-snapshots'); // 统一成绝对路径后再拼目录名
} // 结束目录解析

function combineSignals(signals) { // 合并多个 AbortSignal
  const valid = signals.filter(Boolean); // 去掉空信号
  if (valid.length === 0) return undefined; // 没有信号
  if (valid.length === 1) return valid[0]; // 单个信号直接返回
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(valid); // 原生合并
  const controller = new AbortController(); // 兜底控制器
  const abort = () => controller.abort(); // 中止函数
  for (const signal of valid) { // 遍历信号
    if (signal.aborted) { abort(); break; } // 已中止则立即中止
    signal.addEventListener('abort', abort, { once: true }); // 监听中止
  } // 结束遍历
  return controller.signal; // 返回合并信号
} // 结束信号合并

export async function fetchWithRetry(url, options = {}, policy = {}) { // 带超时与重试的 fetch
  const timeoutMs = policy.timeoutMs ?? 15000; // 单次超时
  const retries = policy.retries ?? 2; // 可重试次数
  const readText = policy.readText === true; // 是否在超时范围内把响应体也读成文本
  let lastError; // 最后一次错误
  for (let attempt = 0; attempt <= retries; attempt += 1) { // 逐次尝试
    const controller = new AbortController(); // 超时控制器
    const timer = setTimeout(() => controller.abort(), timeoutMs); // 到点中止
    const signal = combineSignals([options.signal, controller.signal]); // 合并调用方信号
    try { // 发起请求
      const response = await fetch(url, { ...options, signal }); // 执行请求
      if (response.status >= 500 || response.status === 429) { // 可重试状态
        lastError = new Error(`HTTP ${response.status}`); // 记录错误
        await response.body?.cancel(); // 释放响应体
      } else { // 非可重试状态
        if (!readText) return response; // 不需要读响应体时原样返回
        return { response, text: await response.text() }; // 响应体也在定时器有效期内读完，慢响应体同样会触发超时重试
      } // 结束状态判断
    } catch (error) { // 网络或超时错误
      if (options.signal?.aborted === true) throw error; // 调用方已经取消（页面关闭、请求中断）：立即停手，不要再等退避重试
      lastError = error; // 内建超时与网络抖动仍可重试
    } finally { // 清理定时器
      clearTimeout(timer); // 清除超时
    } // 结束清理
    if (attempt < retries) { // 还有重试机会
      await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1))); // 退避后重试
      if (options.signal?.aborted === true) throw lastError ?? new Error('请求已取消'); // 退避期间被取消也不再发下一次
    } // 结束重试等待
  } // 结束重试循环
  throw lastError ?? new Error('请求失败'); // 抛出最后一次错误
} // 结束 fetchWithRetry

function numberOrNull(value) { // 只接受有限数字
  return typeof value === 'number' && Number.isFinite(value) ? value : null; // 非数字返回 null
} // 结束数字校验

export function stableStringify(value) { // 稳定序列化，避免键顺序造成假变动
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`; // 数组递归
  if (value !== null && typeof value === 'object') { // 对象按 key 排序
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`; // 返回排序后的对象
  } // 结束对象分支
  return JSON.stringify(value); // 基本类型直接序列化
} // 结束稳定序列化

export function normalizeModelName(value) { // 生成用于匹配的名称键
  return String(value ?? '') // 统一成字符串
    .toLowerCase() // 忽略大小写
    .replace(/\([^)]*\)/g, ' ') // 去掉括号里的档位与折扣说明
    .replace(/&/g, ' and ') // 处理 & 符号
    .replace(/[^a-z0-9]+/g, ' ') // 非字母数字转空格
    .replace(/\s+/g, ' ') // 合并空格
    .trim(); // 去掉首尾空格
} // 结束名称归一化

export function apiQuotas(item) { // 读取 API 自带的 Go 三档月度额度（官方 models 端点的 go.monthly_usage）
  const usage = item?.go?.monthly_usage; // 三档额度都挂在 go.monthly_usage 下
  if (usage === null || typeof usage !== 'object') return null; // 只有 free 模型会返回 null，当作无额度数据
  // 端点用 go-plus / go-teams 连字符键，内部统一成 goPlus / goTeams 避免与文档解析键名分叉
  return { go: numberOrNull(usage.go), goPlus: numberOrNull(usage['go-plus']), goTeams: numberOrNull(usage['go-teams']) }; // 返回三档额度
} // 结束 API 额度读取

function normalizeApiModel(item) { // 把 API 条目转成内部模型
  const id = typeof item?.id === 'string' ? item.id.trim() : ''; // 读取模型 id
  const name = typeof item?.name === 'string' && item.name.trim().length > 0 ? item.name.trim() : id; // 读取显示名
  const apiQuota = apiQuotas(item); // API 直接给出的额度，作为文档缺失时的权威来源
  const cost = item?.cost?.text; // 读取文本计费
  const input = numberOrNull(cost?.input?.price); // 输入单价
  const output = numberOrNull(cost?.output?.price); // 输出单价
  const cacheRead = numberOrNull(cost?.input?.cache?.read); // 缓存读单价
  const cacheWrite = numberOrNull(cost?.input?.cache?.write); // 缓存写单价
  const context = numberOrNull(item?.limit?.context); // 上下文窗口
  const maxOutput = numberOrNull(item?.limit?.output); // 最大输出
  return { id, name, input, output, cacheRead, cacheWrite, context, maxOutput, apiQuota, costDigest: stableStringify(item?.cost ?? null), pricingSource: input !== null || output !== null ? 'api' : null }; // 返回内部记录，附带 API 额度
} // 结束 API 模型转换

export async function fetchModels(apiKey, signal) { // 读取实时模型列表
  const headers = { 'user-agent': 'deepseek-harness-opencode-go-monitor/1.0', accept: 'application/json' }; // 标识本客户端
  if (typeof apiKey === 'string' && apiKey.length > 0) headers.authorization = `Bearer ${apiKey}`; // 有 Key 时携带
  const { response, text } = await fetchWithRetry(MODELS_URL, { headers, signal }, { timeoutMs: 15000, retries: 2, readText: true }); // 请求模型端点，响应体同样受超时保护
  if (response.status === 401 || response.status === 403) throw new Error(`认证失败（HTTP ${response.status}），请检查 OpenCode API Key`); // 认证提示
  if (!response.ok) throw new Error(`模型端点返回 HTTP ${response.status}`); // 其他状态错误
  const payload = JSON.parse(text); // 响应体已在超时内读完，这里同步解析
  const list = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : []; // 兼容多种形状
  if (list.length === 0) throw new Error('模型端点没有返回任何模型'); // 空列表视为失败
  return list.map(normalizeApiModel).filter((model) => model.id.length > 0); // 规范化后返回
} // 结束模型抓取

function stripHtml(html) { // 把表格单元格转成纯文本
  return String(html ?? '') // 统一成字符串
    .replace(/<[^>]*>/g, ' ') // 去掉标签
    .replace(/&nbsp;/gi, ' ') // 不换行空格
    .replace(/&amp;/gi, '&') // 转义 &
    .replace(/&lt;/gi, '<') // 转义 <
    .replace(/&gt;/gi, '>') // 转义 >
    .replace(/&quot;/gi, '"') // 转义双引号
    .replace(/&#0*39;|&#x0*27;/gi, "'") // 转义单引号
    .replace(/&mdash;/gi, '—') // 破折号
    .replace(/\s+/g, ' ') // 合并空白
    .trim(); // 去掉首尾空格
} // 结束文本清洗

export function parseMoney(text) { // 解析价格或配额
  const normalized = String(text ?? '').trim(); // 统一成字符串
  if (normalized.length === 0 || normalized === '-') return null; // 空值与占位
  if (/^free$/i.test(normalized)) return 0; // Free 记为 0
  if (/unlimited/i.test(normalized)) return 'unlimited'; // 无限配额
  const matches = [...normalized.matchAll(/\$([0-9]+(?:\.[0-9]+)?)/g)]; // 找出所有美元金额
  if (matches.length === 0) return null; // 没有金额
  return Number(matches[matches.length - 1][1]); // 取最后一个金额（折扣后的现价）
} // 结束金额解析

function parseRequests(value) { // 解析 5h 请求估算
  const normalized = String(value ?? '').replace(/,/g, '').trim(); // 去逗号与空白
  if (/unlimited|∞/i.test(normalized)) return 'unlimited'; // 不限量
  if (normalized.length === 0 || /^(?:-|—|n\/a)$/i.test(normalized)) return null; // 空值
  const number = Number(normalized.replace(/[^0-9.]/g, '')); // 提取数字
  return Number.isFinite(number) ? number : null; // 返回数值
} // 结束请求解析

export function parsePricingTables(html) { // 解析文档页的配额与 5h 请求估算
  const tables = [...String(html ?? '').matchAll(/<table[\s\S]*?<\/table>/gi)].map((match) => match[0]); // 拆出所有表格
  const quotaByPlan = []; // 各套餐配额行
  const requestByPlan = []; // 各套餐 5h 请求行
  const warnings = []; // 解析提示
  let quotaTables = 0; // 配额表数量
  let requestTables = 0; // 请求表数量
  const cellsOf = (row) => [...row.matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((match) => stripHtml(match[1])); // 拆出单元格
  for (const table of tables) { // 逐个表格
    const rows = [...table.matchAll(/<tr[\s\S]*?<\/tr>/gi)].map((match) => match[0]); // 拆出行
    if (rows.length < 2) continue; // 跳过空表
    const header = cellsOf(rows[0]); // 表头
    const isQuota = header.some((cell) => /^monthly limit$/i.test(cell)); // 配额表
    const isRequests = header.some((cell) => /requests per 5 hours/i.test(cell)); // 5h 请求表
    if (!isQuota && !isRequests) continue; // 只看目标表
    const index = isQuota ? quotaTables : requestTables; // 当前套餐序号
    const plan = DEFAULT_PLANS[index] ?? { key: `plan${index}`, label: `Plan ${index + 1}` }; // 按顺序识别套餐
    const byName = new Map(); // 名称到行
    for (const row of rows.slice(1)) { // 逐行解析
      const cells = cellsOf(row); // 单元格
      if (isQuota) { // 配额行
        if (cells.length < 6) continue; // 列数不足
        const name = cells[0]; // 模型名
        if (name.length === 0) continue; // 跳过空名
        const record = { // 文档配额行
          name, // 原始名称
          input: parseMoney(cells[1]), // 输入价
          output: parseMoney(cells[2]), // 输出价
          cacheRead: parseMoney(cells[3]), // 缓存读
          cacheWrite: parseMoney(cells[4]), // 缓存写
          monthlyLimit: parseMoney(cells[cells.length - 1]), // 月度配额
        }; // 结束配额行
        const key = normalizeModelName(name); // 归一化名称
        const previous = byName.get(key); // 已有同模型行
        if (previous === undefined) byName.set(key, record); // 首次出现
        else if (previous.monthlyLimit === null && record.monthlyLimit !== null) byName.set(key, record); // 用有配额的行覆盖
      } else { // 请求行
        if (cells.length < 2) continue; // 列数不足
        const name = cells[0]; // 模型名
        if (name.length === 0) continue; // 跳过空名
        const record = { name, fiveHour: parseRequests(cells[1]) }; // 只取 5h 列
        const key = normalizeModelName(name); // 归一化名称
        const previous = byName.get(key); // 已有同模型行
        if (previous === undefined) byName.set(key, record); // 首次出现
        else if (previous.fiveHour === null && record.fiveHour !== null) byName.set(key, record); // 用有数值的行覆盖
      } // 结束行类型
    } // 结束行循环
    if (isQuota) { quotaByPlan[index] = [...byName.values()]; quotaTables += 1; } // 保存配额表
    else { requestByPlan[index] = [...byName.values()]; requestTables += 1; } // 保存请求表
  } // 结束表格循环
  const plans = DEFAULT_PLANS.map((plan, index) => ({ key: plan.key, label: plan.label, rows: quotaByPlan[index] ?? [], requests: requestByPlan[index] ?? [] })); // 统一三档套餐
  if (quotaTables === 0) warnings.push('定价文档中没有找到配额表，配额将沿用上次快照或为空'); // 结构变化提示
  if (requestTables === 0) warnings.push('定价文档中没有找到 5h 请求估算表，5h 请求将沿用上次快照或为空'); // 请求表提示
  return { plans, warnings }; // 返回解析结果
} // 结束文档解析

export async function fetchPricingDocs(signal) { // 抓取并解析定价文档
  const { response, text: html } = await fetchWithRetry(DOCS_URL, { headers: { 'user-agent': 'deepseek-harness-opencode-go-monitor/1.0', accept: 'text/html' }, signal }, { timeoutMs: 20000, retries: 1, readText: true }); // 请求文档，响应体也在超时内读完
  if (!response.ok) throw new Error(`定价文档返回 HTTP ${response.status}`); // 状态错误
  return { ...parsePricingTables(html), url: response.url || DOCS_URL }; // 返回解析结果与最终地址
} // 结束文档抓取

export function mergeModelData(apiModels, docs, previousModels = []) { // 合并 API 与文档数据
  const docPlans = docs?.plans ?? []; // 文档套餐
  const docRows = new Map(); // 归一化名称到文档行
  for (const plan of docPlans) { // 遍历文档套餐
    for (const row of plan.rows) { // 遍历行
      const key = normalizeModelName(row.name); // 归一化
      const existing = docRows.get(key); // 现有行
      if (existing === undefined) docRows.set(key, row); // 首次
      else if (existing.monthlyLimit === null && row.monthlyLimit !== null) docRows.set(key, row); // 补配额
    } // 结束行遍历
  } // 结束套餐遍历
  // 始终按三档套餐遍历：文档只解析出一两档时，其余档位也要有键，否则配额对象会缺字段、界面读到 undefined
  const plansForMerge = DEFAULT_PLANS.map((plan) => { // 每个套餐预先建好名称索引，避免逐模型重复归一化
    const source = docPlans.find((candidate) => candidate.key === plan.key) ?? { ...plan, rows: [], requests: [] }; // 文档失败或缺档时仍保留该档
    const rowsByName = new Map(); // 归一化名称到配额行
    for (const row of source.rows ?? []) { // 逐行登记配额
      const key = normalizeModelName(row.name); // 归一化名称只算一次
      if (!rowsByName.has(key)) rowsByName.set(key, row); // 同名多行时保持原先的首次命中语义
    } // 结束配额行登记
    const requestsByName = new Map(); // 归一化名称到 5h 请求行
    for (const request of source.requests ?? []) { // 逐行登记请求估算
      const key = normalizeModelName(request.name); // 归一化名称只算一次
      if (!requestsByName.has(key)) requestsByName.set(key, request); // 同名多行时保持原先的首次命中语义
    } // 结束请求行登记
    return { key: plan.key, label: plan.label, rowsByName, requestsByName }; // 返回带索引的套餐数据
  }); // 结束套餐预归一化
  const previousById = new Map(previousModels.map((model) => [model.id, model])); // 上次快照
  return apiModels.map((model) => { // 逐模型合并
    const normalizedName = normalizeModelName(model.name); // 名称键
    const normalizedId = normalizeModelName(model.id); // id 键
    const row = docRows.get(normalizedName) ?? docRows.get(normalizedId); // 文档行
    const previous = previousById.get(model.id); // 上次记录
    const quotas = {}; // 三档配额
    const requests5h = {}; // 三档 5h 请求
    let matchedDocs = false; // 是否命中文档
    let matchedApiQuota = false; // 是否命中 API 自带额度
    let matchedRequests = false; // 是否命中请求表
    const targetName = normalizeModelName(row?.name ?? model.name); // 文档中的目标名称，只算一次
    for (const plan of plansForMerge) { // 每个套餐
      const planRow = plan.rowsByName.get(targetName); // 套餐内按预建索引直接匹配
      if (planRow?.monthlyLimit !== undefined) matchedDocs = true; // 命中文档
      const apiQuota = model.apiQuota?.[plan.key]; // 本套餐下 API 给出的额度
      if (typeof apiQuota === 'number') matchedApiQuota = true; // 记录命中
      // API 额度优先：文档页已不再提供月度额度表，端点 go.monthly_usage 才是 Go 订阅的真实口径
      quotas[plan.key] = (typeof apiQuota === 'number' ? apiQuota : null) ?? planRow?.monthlyLimit ?? previous?.quotas?.[plan.key] ?? null; // API 优先，其次文档，最后上次
      const requestRow = plan.requestsByName.get(normalizedName) ?? plan.requestsByName.get(normalizedId); // 套餐内请求按预建索引匹配
      if (requestRow?.fiveHour !== undefined && requestRow.fiveHour !== null) matchedRequests = true; // 命中请求表
      requests5h[plan.key] = requestRow?.fiveHour ?? previous?.requests5h?.[plan.key] ?? null; // 请求优先，其次上次
    } // 结束套餐循环
    return { // 合并后的模型
      ...model, // API 字段
      input: model.input ?? row?.input ?? null, // 价格回退文档
      output: model.output ?? row?.output ?? null, // 输出价回退文档
      cacheRead: model.cacheRead ?? row?.cacheRead ?? null, // 缓存读回退
      cacheWrite: model.cacheWrite ?? row?.cacheWrite ?? null, // 缓存写回退
      pricingSource: model.pricingSource ?? (row ? 'docs' : null), // 价格来源
      quotas, // 三档配额
      requests5h, // 三档 5h 请求
      quotaSource: matchedApiQuota ? 'api' : matchedDocs ? 'docs' : previous ? 'previous' : null, // 配额来源：API 优先
      requestSource: matchedRequests ? 'docs' : previous ? 'previous' : null, // 请求来源
    }; // 结束合并
  }); // 结束模型映射
} // 结束数据合并

function comparePrice(changes, field, from, to) { // 比较价格字段
  if (typeof from === 'number' && typeof to === 'number' && from !== to) { // 两边都有值且不同
    changes.push({ kind: 'price', field, from, to }); // 记录价格变动
  } // 结束比较
} // 结束价格比较

export function diffSnapshots(previous, next) { // 对比两次快照
  const nextById = new Map(next.models.map((model) => [model.id, model])); // 本次模型
  const previousById = new Map((previous?.models ?? []).map((model) => [model.id, model])); // 上次模型
  if (!previous) return { baseline: true, added: [], removed: [], changed: [], counts: { added: 0, removed: 0, changed: 0, total: next.models.length } }; // 首次建立基线
  const added = next.models.filter((model) => !previousById.has(model.id)).map((model) => ({ id: model.id, name: model.name })); // 新增模型
  const removed = (previous.models ?? []).filter((model) => !nextById.has(model.id)).map((model) => ({ id: model.id, name: model.name })); // 移除模型
  const changed = []; // 变动模型
  for (const model of next.models) { // 逐模型比较
    const before = previousById.get(model.id); // 上次记录
    if (!before) continue; // 新增已单独处理
    const changes = []; // 字段变动
    comparePrice(changes, 'input', before.input, model.input); // 输入价
    comparePrice(changes, 'output', before.output, model.output); // 输出价
    comparePrice(changes, 'cacheRead', before.cacheRead, model.cacheRead); // 缓存读
    comparePrice(changes, 'cacheWrite', before.cacheWrite, model.cacheWrite); // 缓存写
    if (typeof before.costDigest === 'string' && typeof model.costDigest === 'string' && before.costDigest !== model.costDigest && !changes.some((change) => change.kind === 'price')) { // 计费规则变化
      changes.push({ kind: 'price', field: 'cost', from: null, to: null }); // 记录规则变化
    } // 结束规则比较
    for (const plan of DEFAULT_PLANS) { // 三档配额
      const from = before.quotas?.[plan.key] ?? null; // 上次配额
      const to = model.quotas?.[plan.key] ?? null; // 本次配额
      if (from !== to) changes.push({ kind: 'quota', field: plan.key, from, to }); // 记录配额变动
    } // 结束配额比较
    for (const plan of DEFAULT_PLANS) { // 三档 5h 请求
      const from = before.requests5h?.[plan.key] ?? null; // 上次请求
      const to = model.requests5h?.[plan.key] ?? null; // 本次请求
      if (from !== null && to !== null && from !== to) changes.push({ kind: 'request', field: plan.key, from, to }); // 记录请求变动
    } // 结束请求比较
    if (changes.length > 0) changed.push({ id: model.id, name: model.name, changes }); // 保存变动
  } // 结束模型比较
  return { baseline: false, added, removed, changed, counts: { added: added.length, removed: removed.length, changed: changed.length, total: next.models.length } }; // 返回差异
} // 结束快照对比

export function makeSnapshot(models, docs, diff, warnings, now = new Date()) { // 组装快照
  return { // 快照结构
    version: SNAPSHOT_VERSION, // 格式版本
    checkedAt: now.toISOString(), // 检查时间
    source: { models: MODELS_URL, docs: docs?.url ?? DOCS_URL, plans: (docs?.plans ?? []).map((plan) => plan.label) }, // 数据来源
    baseline: diff.baseline, // 是否基线
    counts: diff.counts, // 数量摘要
    diff: { added: diff.added, removed: diff.removed, changed: diff.changed }, // 差异详情
    models, // 完整模型快照
    warnings, // 警告
  }; // 结束快照
} // 结束快照组装

export async function listSnapshotFiles(dir = snapshotDir()) { // 列出快照文件
  try { // 读取目录
    const entries = await fs.readdir(dir); // 文件列表
    return entries.filter((name) => /^snapshot-.*\.json$/.test(name)).sort().reverse(); // 按时间倒序
  } catch (error) { // 目录不存在
    if (error?.code === 'ENOENT') return []; // 视为空
    throw error; // 其他错误继续抛出
  } // 结束异常
} // 结束列目录

export async function readSnapshots(dir = snapshotDir(), limit = MAX_SNAPSHOTS) { // 读取最近快照
  const files = await listSnapshotFiles(dir); // 文件列表
  const selected = files.slice(0, Math.max(limit, 1)); // 限制数量
  const results = await Promise.all(selected.map(async (file) => { // 并发读取，多个文件的 I/O 等待重叠
    try { // 读取单个文件
      const raw = await fs.readFile(path.join(dir, file), 'utf8'); // 读取文本
      const parsed = JSON.parse(raw); // 解析 JSON
      if (parsed && parsed.version === SNAPSHOT_VERSION && Array.isArray(parsed.models)) { // 校验版本
        return { file, ...parsed }; // 保存有效快照
      } // 结束校验
      return null; // 结构不符视为损坏
    } catch (error) { // 损坏文件
      /* 跳过损坏文件 */ // 不阻断历史
      return null; // 损坏文件用空值占位
    } // 结束异常
  })); // 等全部读取结束
  return results.filter((snapshot) => snapshot !== null); // 保持时间倒序并跳过损坏项
} // 结束读取

function historyEntryOf(snapshot) { // 从快照里抽出历史列表需要的精简字段
  return { // 只保留界面展示与差异需要的字段
    checkedAt: snapshot.checkedAt, // 检查时间
    baseline: snapshot.baseline === true, // 是否基线
    counts: snapshot.counts ?? { added: 0, removed: 0, changed: 0, total: 0 }, // 数量摘要
    added: snapshot.diff?.added ?? [], // 新增
    removed: snapshot.diff?.removed ?? [], // 移除
    changed: snapshot.diff?.changed ?? [], // 变动
    warnings: snapshot.warnings ?? [], // 警告
  }; // 结束精简条目
} // 结束历史条目生成

function historyIndexPath(dir) { // 历史索引文件路径
  return path.join(dir, HISTORY_INDEX_FILE); // 与快照同目录，便于一起清理
} // 结束路径解析

async function readHistoryIndex(dir) { // 读取轻量历史索引
  try { // 文件缺失或损坏都当作没有索引
    const parsed = JSON.parse(await fs.readFile(historyIndexPath(dir), 'utf8')); // 读出 JSON
    if (!Array.isArray(parsed?.entries)) return null; // 结构不符当作没有索引
    const files = Array.isArray(parsed.files) && parsed.files.every((name) => typeof name === 'string') ? parsed.files : null; // 旧版索引没有文件名列表，读取时触发重建
    return { entries: parsed.entries, files }; // 返回条目与它们对应的快照文件名
  } catch (error) { // 读取失败
    return null; // 让调用方决定回退还是重建
  } // 结束容错
} // 结束读取索引

async function writeHistoryIndex(entries, dir, files) { // 原子写入历史索引
  await fs.mkdir(dir, { recursive: true, mode: 0o700 }); // 保证目录存在且仅本人可读
  const target = historyIndexPath(dir); // 目标文件
  const temp = path.join(dir, `.${HISTORY_INDEX_FILE}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`); // 临时文件
  try { // 写入过程
    await fs.writeFile(temp, JSON.stringify({ entries: entries.slice(0, MAX_SNAPSHOTS), files: files.slice(0, MAX_SNAPSHOTS) }), { mode: 0o600 }); // 紧凑写入条目与对应的文件名清单
    await fs.rename(temp, target); // 同目录原子替换
  } catch (error) { // 写入失败
    await fs.rm(temp, { force: true }); // 清理临时文件
    throw error; // 交给调用方决定是否兜底
  } // 结束异常
} // 结束索引写入

async function updateHistoryIndex(snapshot, dir, writtenFile) { // 把本次检查写进轻量历史索引
  const existing = await readHistoryIndex(dir); // 先读旧索引
  const files = (await listSnapshotFiles(dir)).slice(0, MAX_SNAPSHOTS); // 当前磁盘上的快照文件，按读取顺序截到索引上限
  const remaining = files.filter((name) => name !== writtenFile); // 去掉刚写的新文件后应全部能在旧索引里找到
  const reusable = existing !== null && Array.isArray(existing.files) // 旧索引完整且带文件名清单才能复用
    && remaining.length <= existing.files.length // 旧索引不能比磁盘上的旧文件还少
    && remaining.every((name, index) => existing.files[index] === name); // 只允许修剪掉最旧的尾部，中间缺一份就重建
  let entries; // 新的历史条目，与 files 一一对应
  if (reusable) { // 旧索引与上一轮快照完全对得上
    const previous = new Map(existing.files.map((name, index) => [name, existing.entries[index] ?? null])); // 文件名到旧条目
    entries = files.map((name) => (name === writtenFile ? historyEntryOf(snapshot) : (previous.get(name) ?? null))); // 保留旧条目并插入本次新条目
  } else { // 首次启用、索引缺失，或上次写入中断导致错位
    const snapshots = await readSnapshots(dir, MAX_SNAPSHOTS); // 从现有快照重建，保证中间漏掉的条目也补回来
    const byFile = new Map(snapshots.map((item) => [item.file, item])); // 文件名到快照内容
    entries = files.map((name) => { const item = byFile.get(name); return item ? historyEntryOf(item) : null; }); // 损坏文件留空占位保持对齐
  } // 结束重建分支
  await writeHistoryIndex(entries, dir, files); // 原子写入索引与文件名清单
} // 结束索引更新

export async function pruneSnapshots(dir = snapshotDir(), keep = MAX_SNAPSHOTS) { // 修剪旧快照
  const files = await listSnapshotFiles(dir); // 文件列表
  for (const file of files.slice(keep)) { // 超出保留数
    await fs.rm(path.join(dir, file), { force: true }); // 删除
  } // 结束循环
} // 结束修剪

export async function writeSnapshot(snapshot, dir = snapshotDir()) { // 原子写入快照
  await fs.mkdir(dir, { recursive: true, mode: 0o700 }); // 创建目录
  const stamp = snapshot.checkedAt.replace(/[:.]/g, '-'); // 文件名安全时间戳
  const unique = Math.random().toString(36).slice(2, 8); // 同一毫秒内的两次检查也要落到不同文件，否则 rename 会静默覆盖
  const file = `snapshot-${stamp}-${unique}.json`; // 目标文件名：时间戳前缀保证排序仍然按时间倒序
  const temp = path.join(dir, `.${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`); // 临时文件
  try { // 写入临时文件
    await fs.writeFile(temp, JSON.stringify(snapshot), { mode: 0o600 }); // 紧凑写入：内容少一半、读写更快
    await fs.rename(temp, path.join(dir, file)); // 同目录原子替换
  } catch (error) { // 写入失败
    await fs.rm(temp, { force: true }); // 清理临时文件
    throw error; // 继续抛出
  } // 结束异常
  await pruneSnapshots(dir); // 修剪旧文件
  await updateHistoryIndex(snapshot, dir, file).catch(async () => { // 索引写入失败时删掉旧索引，读历史会退回整份快照
    await fs.rm(historyIndexPath(dir), { force: true }).catch(() => undefined); // 清理失败也不影响已落盘的快照
  }); // 结束索引兜底
  return file; // 返回文件名
} // 结束写入

export async function readHistory(limit = 20, dir = snapshotDir()) { // 读取历史差异
  const clamped = Math.min(Math.max(Math.trunc(limit) || 20, 1), MAX_SNAPSHOTS); // 限制数量
  const observed = (await listSnapshotFiles(dir)).slice(0, MAX_SNAPSHOTS); // 当前磁盘上的快照清单，截到索引上限
  const index = await readHistoryIndex(dir); // 轻量索引：只读小文件，不解析整份模型快照
  const consistent = index !== null && Array.isArray(index.files) // 索引存在且带文件名清单
    && index.files.length === observed.length // 文件数量一致
    && index.files.every((name, position) => name === observed[position]); // 文件名逐项一致，崩溃漏写或旧索引都会走重建
  if (consistent) return index.entries.filter((entry) => entry !== null && typeof entry === 'object').slice(0, clamped); // 索引可信时直接截取有效条目
  const snapshots = await readSnapshots(dir, MAX_SNAPSHOTS); // 索引缺失、旧版或与磁盘不一致：从快照重建完整历史
  const byFile = new Map(snapshots.map((item) => [item.file, item])); // 文件名到快照内容
  const entries = observed.map((name) => { const item = byFile.get(name); return item ? historyEntryOf(item) : null; }); // 与磁盘清单对齐，损坏文件留空占位
  if (observed.length > 0 || index !== null) await writeHistoryIndex(entries, dir, observed).catch(() => undefined); // 顺手修复索引，失败也不影响本次返回
  return entries.filter((entry) => entry !== null).slice(0, clamped); // 返回有效条目
} // 结束历史读取

export async function readStatus(dir = snapshotDir()) { // 读取最近一次状态
  const snapshots = await readSnapshots(dir, 1); // 最近快照
  const snapshot = snapshots[0] ?? null; // 第一条
  if (!snapshot) return null; // 没有快照
  return { checkedAt: snapshot.checkedAt, baseline: snapshot.baseline === true, counts: snapshot.counts ?? { added: 0, removed: 0, changed: 0, total: 0 }, warnings: snapshot.warnings ?? [], models: snapshot.models ?? [] }; // 返回状态
} // 结束状态读取

export async function performCheck(options = {}) { // 执行一次检查
  const dir = options.dir ?? snapshotDir(); // 快照目录
  const now = options.now instanceof Date ? options.now : new Date(); // 检查时间
  const previousSnapshots = await readSnapshots(dir, 1); // 最近一次快照
  const previous = previousSnapshots[0] ?? null; // 上次快照
  const warnings = []; // 警告
  const docsPromise = fetchPricingDocs(options.signal).then( // 先并行启动文档抓取，把成功与失败都包装成不会抛出的结果
    (value) => ({ ok: true, value }), // 文档成功
    (error) => ({ ok: false, error }), // 文档失败，稍后按原逻辑记成警告
  ); // 结束文档抓取包装
  const apiModels = await fetchModels(options.apiKey ?? '', options.signal); // 拉取实时模型；失败仍按原逻辑整体报错
  const docsOutcome = await docsPromise; // 等并行抓取文档的结果
  let docs = null; // 文档结果
  if (docsOutcome.ok) { // 文档抓取成功
    docs = docsOutcome.value; // 保存文档结果
    warnings.push(...(docs.warnings ?? [])); // 收集文档提示
  } else { // 文档抓取失败
    const error = docsOutcome.error; // 取出失败原因
    warnings.push(`定价文档抓取失败，配额与 5h 请求沿用上次快照：${error instanceof Error ? error.message : String(error)}`); // 记录提示
  } // 结束文档容错
  const merged = mergeModelData(apiModels, docs, previous?.models ?? []); // 合并数据
  if (docs && docs.plans.length > 0 && merged.every((model) => Object.values(model.quotas ?? {}).every((value) => value === null))) { // 配额全部未命中
    warnings.push('文档与模型端点都没有匹配到任何模型的配额'); // 匹配失败提示（额度现在主要来自模型端点）
  } // 结束匹配检查
  if (docs && docs.plans.length > 0 && merged.every((model) => Object.values(model.requests5h ?? {}).every((value) => value === null))) { // 请求全部未命中
    warnings.push('文档已抓取，但没有匹配到任何模型的 5h 请求估算'); // 请求匹配失败提示
  } // 结束请求检查
  const provisional = makeSnapshot(merged, docs, { baseline: false, added: [], removed: [], changed: [], counts: { added: 0, removed: 0, changed: 0, total: merged.length } }, warnings, now); // 临时快照
  const diff = diffSnapshots(previous, provisional); // 计算差异
  const snapshot = { ...provisional, baseline: diff.baseline, counts: diff.counts, diff: { added: diff.added, removed: diff.removed, changed: diff.changed } }; // 最终快照
  const file = await writeSnapshot(snapshot, dir); // 原子写入
  return { ok: true, checkedAt: snapshot.checkedAt, baseline: diff.baseline, counts: diff.counts, added: diff.added, removed: diff.removed, changed: diff.changed, warnings: snapshot.warnings, models: snapshot.models, file, plans: (docs?.plans ?? []).map((plan) => plan.label) }; // 返回检查结果与当前模型
} // 结束检查

export const USAGE_WINDOWS = [ // 服务端返回的三个额度窗口，顺序即展示顺序
  { key: 'rolling', labelKey: 'ocWindowRolling' }, // 5 小时滚动窗口
  { key: 'weekly', labelKey: 'ocWindowWeekly' }, // 每周窗口
  { key: 'monthly', labelKey: 'ocWindowMonthly' }, // 每月窗口
]; // 结束窗口定义
const LEGACY_CONSOLE_ORIGIN = 'https://console.opencode.ai'; // 旧版 Console 域名，访问时会 301，统一改写成主站
const OFFICIAL_CONSOLE_PAGE_URL = 'https://opencode.ai/console'; // 默认打开的用量页，与官方 Console 一致
const USAGE_TIMEOUT_MS = 15000; // 用量接口超时，超时后仍要报出余额为空而不是整块失败
export const MAX_USAGE_HISTORY = 2000; // 额度读数最多保留的条数，按 5 小时内多次刷新估算足够覆盖一个月
const USAGE_HISTORY_MIN_GAP_MS = 60_000; // 两次读数间隔不足一分钟就不再记录，避免密集刷新把历史撑满
const APPROVED_ORIGINS_FILE = 'approved-usage-origins.json'; // 用户确认过可以携带已保存 Key 的自定义来源
const MAX_APPROVED_ORIGINS = 20; // 确认过的来源只留最近这些条，避免文件无限长大
const HISTORY_INDEX_FILE = 'history.json'; // 轻量差异历史索引，读历史时不必解析整份模型快照

function clampPercent(value) { // 把百分比收敛到 0-100
  const number = numberOrNull(value); // 只接受有限数字
  return number === null ? null : Math.max(0, Math.min(100, number)); // 越界值截断，非数字返回 null
} // 结束百分比收敛

function windowFromPayload(item) { // 解析单个额度窗口
  const percent = clampPercent(item?.percent); // 已用百分比
  if (percent === null) return null; // 缺字段视为该窗口无数据
  const resetsAt = typeof item?.resetsAt === 'string' && Number.isFinite(Date.parse(item.resetsAt)) ? item.resetsAt : null; // 重置时刻，非法日期置空
  return { percent, remaining: Math.max(0, Math.round((100 - percent) * 10) / 10), limited: item?.status === 'rate-limited', status: typeof item?.status === 'string' ? item.status : 'ok', resetsAt }; // 剩余百分比由已用推算
} // 结束窗口解析

export function parseUsagePayload(payload) { // 把 /zen/go/v1/usage 的响应转成内部结构
  const usage = payload?.usage ?? {}; // 响应用 usage 包裹（实测为字符串百分比）
  const windows = {}; // 三个窗口的结果
  for (const window of USAGE_WINDOWS) { // 逐个窗口解析
    windows[window.key] = windowFromPayload(usage[window.key]); // 缺数据时为 null
  } // 结束窗口遍历
  return { windows, fetchedAt: new Date().toISOString() }; // 附带抓取时间
} // 结束用量解析

export async function fetchUsage(apiKey, signal, options = {}) { // 读取 OpenCode Go 剩余额度
  const key = typeof apiKey === 'string' ? apiKey.trim() : ''; // 统一 Key 输入
  if (key.length === 0) throw new Error('还没有保存 OpenCode API Key，无法查询用量'); // 无 Key 直接给出可行动提示
  const url = options.url ?? USAGE_URL; // 允许测试传入替身地址
  const headers = { 'user-agent': 'deepseek-harness-opencode-go-monitor/1.0', accept: 'application/json', authorization: `Bearer ${key}` }; // 与桌面版相同的鉴权头
  if (options.orgId) headers['x-opencode-org-id'] = options.orgId; // 团队工作区需要带上组织 id 才能看到本成员额度
  const { response, text } = await fetchWithRetry(url, { headers, signal }, { timeoutMs: USAGE_TIMEOUT_MS, retries: 1, readText: true }); // 超时与一次重试，响应体也在超时内读完
  if (response.status === 401 || response.status === 403) { // 权限问题
    await response.body?.cancel(); // 释放响应体
    throw new Error(`用量查询认证失败（HTTP ${response.status}）：这个 Key 可能不是 Console 的 oc_sk_ 密钥，或当前 IP 被限制`); // 指向真正的失败原因
  } // 结束权限分支
  if (!response.ok) { // 其他状态码
    await response.body?.cancel(); // 释放响应体
    throw new Error(`用量接口返回 HTTP ${response.status}`); // 保留状态便于排查
  } // 结束状态判断
  let payload = null; // 解析后的 JSON，坏体按空处理
  try { payload = JSON.parse(text); } catch (error) { payload = null; } // 响应体已读完，这里同步解析，坏体不抛错
  if (payload === null) throw new Error('用量接口返回了无法解析的内容'); // 明确失败而不是显示空白
  const parsed = parseUsagePayload(payload); // 规范化结构
  if (USAGE_WINDOWS.every((window) => parsed.windows[window.key] === null)) throw new Error('用量接口没有返回任何额度窗口'); // 结构变化时提示
  return parsed; // 返回解析结果
} // 结束用量抓取

function hostOf(value) { // 取出主机名并去掉 IPv6 的方括号
  const host = String(value ?? '').trim().toLowerCase(); // 统一大小写与空白
  return host.replace(/^\[|\]$/g, ''); // URL 会把 IPv6 主机名包在方括号里
} // 结束主机名提取

function isLoopbackHost(value) { // 本机地址：允许用 http 走本地代理
  const host = hostOf(value); // 统一格式
  if (host === 'localhost' || host === '::1') return true; // 常见本机名与 IPv6
  return /^127\./.test(host); // 整个 127.0.0.0/8 都算本机
} // 结束本机判断

function isPrivateHost(value) { // 内网地址：自定义来源不该指向这里，否则等于让 Host 去探内网
  const host = hostOf(value); // 统一格式
  if (/^(10\.|192\.168\.|169\.254\.|0\.)/.test(host)) return true; // 私有网段与链路本地、保留网段
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true; // 172.16.0.0/12
  if (host === '::' || /^f[cd]/.test(host)) return true; // IPv6 未指定与唯一本地地址
  return /^fe[89ab]/.test(host); // IPv6 链路本地
} // 结束内网判断

function isOfficialHost(value) { // opencode.ai 及其子域：官方来源不需要额外确认
  const host = hostOf(value); // 统一格式
  return host === 'opencode.ai' || host.endsWith('.opencode.ai'); // 只认这一棵域
} // 结束官方域判断

export function normalizeWebOrigin(raw) { // 校验并规范化用户填写的接口地址
  const text = typeof raw === 'string' ? raw.trim() : ''; // 统一成字符串
  if (text.length === 0) return null; // 空值表示未填写
  let parsed; // 解析结果
  try { // 解析 URL
    parsed = new URL(text); // 构造 URL
  } catch (error) { // 非法地址
    throw new UsageInputError('接口地址不是合法的 URL'); // 明确错误
  } // 结束解析
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new UsageInputError('接口地址必须是 http 或 https'); // 只接受网页协议
  if (parsed.username.length > 0 || parsed.password.length > 0) throw new UsageInputError('接口地址不能包含账号密码'); // 拒绝把凭据塞进地址
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) throw new UsageInputError('远程用量来源必须用 https，只有本机地址可以用 http'); // 明文传输会把 Key 暴露在链路上
  if (!isLoopbackHost(parsed.hostname) && isPrivateHost(parsed.hostname)) throw new UsageInputError('用量来源不能指向内网地址'); // 挡住让 Host 代打内网的入口
  return parsed.origin === LEGACY_CONSOLE_ORIGIN ? 'https://opencode.ai' : parsed.origin; // 旧域名统一改写到主站
} // 结束地址规范化

export function usagePageUrl(origin) { // 拼接 Console 用量页
  return origin === null || origin === undefined ? OFFICIAL_CONSOLE_PAGE_URL : `${origin}/console`; // 没有自定义地址时指向默认 Console
} // 结束用量页地址

function approvedOriginsPath(dir) { // 已确认来源清单的路径
  return path.join(dir, APPROVED_ORIGINS_FILE); // 与额度缓存同目录，便于一起清理
} // 结束路径解析

export async function readApprovedOrigins(dir = snapshotDir()) { // 读取用户确认过的自定义来源
  try { // 文件缺失或损坏都按空清单处理
    const parsed = JSON.parse(await fs.readFile(approvedOriginsPath(dir), 'utf8')); // 读出 JSON
    const list = Array.isArray(parsed?.origins) ? parsed.origins : []; // 只认 origins 数组
    return list.filter((item) => typeof item === 'string' && item.length > 0); // 过滤脏数据
  } catch (error) { // 没有这个文件就是还没确认过任何来源
    return []; // 空清单
  } // 结束容错
} // 结束读取

export async function approveUsageOrigin(origin, dir = snapshotDir()) { // 记下用户用自己填的 Key 确认过的来源
  if (typeof origin !== 'string' || origin.length === 0) return; // 空值不记录
  const existing = await readApprovedOrigins(dir); // 先读旧清单
  const next = [origin, ...existing.filter((item) => item !== origin)].slice(0, MAX_APPROVED_ORIGINS); // 新确认的排前面并限长
  await fs.mkdir(dir, { recursive: true, mode: 0o700 }); // 保证目录存在且仅本人可读
  const target = approvedOriginsPath(dir); // 目标文件
  const temp = path.join(dir, `.${APPROVED_ORIGINS_FILE}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`); // 临时文件，避免写一半
  try { // 原子写入
    await fs.writeFile(temp, JSON.stringify({ origins: next }), { mode: 0o600 }); // 只存 origin，不含任何密钥
    await fs.rename(temp, target); // 同目录原子替换
  } catch (error) { // 写入失败
    await fs.rm(temp, { force: true }); // 清理临时文件
    throw error; // 交给调用方决定是否忽略
  } // 结束异常
} // 结束确认记录

async function assertOriginAllowed(origin, options) { // 决定这次能不能把已保存的 Key 发到该来源
  if (origin === null || origin === undefined) return; // 未填写即官方地址，天然可信
  const { hostname } = new URL(origin); // 取出主机名
  if (isOfficialHost(hostname) || isLoopbackHost(hostname)) return; // 官方域与本机代理直接放行
  const approved = await readApprovedOrigins(options.dir); // 用户确认过的来源
  if (approved.includes(origin)) return; // 确认过就放行
  if (options.explicitKey === true) { // 同一次请求里用户自己填了 Key，视作一次明确确认
    await approveUsageOrigin(origin, options.dir).catch(() => undefined); // 记录失败不影响本次请求
    return; // 放行
  } // 结束确认分支
  throw new UsageInputError('这个用量来源还没确认过：请在同一面板里填入 API Key 查询一次，确认之后就不再需要'); // 挡住悄悄把已保存的 Key 发给陌生主机
} // 结束来源校验

function usageFilePath(dir) { // 剩余额度缓存的路径
  return path.join(dir, 'usage.json'); // 与模型快照同目录，便于一起清理
} // 结束路径解析

export async function readUsage(dir = snapshotDir()) { // 读取上一次成功保存的额度
  try { // 容错读取
    const raw = await fs.readFile(usageFilePath(dir), 'utf8'); // 读取文本
    const parsed = JSON.parse(raw); // 解析 JSON
    if (parsed && typeof parsed === 'object' && parsed.windows && typeof parsed.windows === 'object') return parsed; // 只接受有窗口的结构
    return null; // 结构不符视为无缓存
  } catch (error) { // 文件不存在或损坏
    return null; // 缓存缺失不影响主流程
  } // 结束容错
} // 结束额度读取

export function appendUsageHistory(previous, entry, limit = MAX_USAGE_HISTORY) { // 把本次读数追加到历史
  const list = Array.isArray(previous) ? previous.filter((item) => item !== null && typeof item === 'object') : []; // 过滤掉异常条目
  const last = list[list.length - 1]; // 最后一条
  if (last && typeof last.at === 'number' && entry.at - last.at < USAGE_HISTORY_MIN_GAP_MS) { // 间隔太短
    return list.slice(-limit); // 直接沿用原历史，避免密集刷新
  } // 结束间隔判断
  list.push(entry); // 追加本次读数
  return list.slice(-limit); // 只保留最近的若干条
} // 结束历史追加

function historyEntry(usage) { // 历史只需要分析用得到的字段，其余派生字段会白白撑大文件
  const windows = {}; // 精简后的三窗口读数
  for (const window of USAGE_WINDOWS) { // 逐窗口取值
    const item = usage.windows?.[window.key]; // 该窗口读数
    if (item === null || item === undefined) { windows[window.key] = null; continue; } // 缺数据照实留空
    windows[window.key] = { percent: item.percent, resetsAt: item.resetsAt ?? null }; // 只留百分比与重置时刻
  } // 结束取值
  return { at: Date.parse(usage.fetchedAt) || Date.now(), windows }; // 读数时间与精简窗口
} // 结束历史条目

export async function writeUsage(usage, dir = snapshotDir()) { // 原子写入额度缓存
  await fs.mkdir(dir, { recursive: true, mode: 0o700 }); // 保证目录存在且仅本人可读
  const target = usageFilePath(dir); // 目标文件
  const temp = path.join(dir, `.usage.json.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`); // 临时文件
  try { // 写入过程
    await fs.writeFile(temp, JSON.stringify(usage), { mode: 0o600 }); // 只写额度且不缩进：文件小一半，写放大随之减半
    await fs.rename(temp, target); // 同目录原子替换
  } catch (error) { // 写入失败
    await fs.rm(temp, { force: true }); // 清理临时文件
    throw error; // 继续抛出
  } // 结束异常
} // 结束额度写入

export async function performUsageCheck(options = {}) { // 查询一次额度并缓存
  const dir = options.dir ?? snapshotDir(); // 缓存目录
  const apiKey = typeof options.apiKey === 'string' ? options.apiKey.trim() : ''; // 本次使用的 Key
  const stored = await readUsage(dir); // 先取上次结果，失败时还能展示
  const errors = []; // 各来源的失败原因
  let usage = null; // 成功的额度
  let source = 'models'; // 默认沿用上方的模型端点来源
  let origin = null; // 实际使用的 Console 地址
  const url = typeof options.usageUrl === 'string' && options.usageUrl.trim().length > 0 ? options.usageUrl.trim() : USAGE_URL; // 默认官方地址，可通过设置覆盖
  try { // 允许使用自定义来源
    origin = normalizeWebOrigin(url); // 自定义地址写入来源提示
  } catch (error) { // 原始地址不是合法来源
    origin = null; // 视为使用默认
  } // 结束来源解析
  let fallbackOrigin = null; // 备用来源的 origin，确认与页面地址都要用
  try { // 备用地址同样先规范化
    fallbackOrigin = normalizeWebOrigin(options.fallbackUrl); // 非法地址按未填写处理
  } catch (error) { // 备用地址不合法就忽略
    fallbackOrigin = null; // 不影响主来源
  } // 结束备用解析
  // 已保存的 Key 不允许被一次请求带去任意主机，否则任何同源页面都能借这个路由把 Key 发出去
  await assertOriginAllowed(origin, { dir, explicitKey: options.explicitKey === true }); // 校验主来源
  await assertOriginAllowed(fallbackOrigin, { dir, explicitKey: options.explicitKey === true }); // 校验备用来源
  if (apiKey.length > 0) { // 有 Key 才请求
    try { // 主来源
      const parsed = await fetchUsage(apiKey, options.signal, { url, orgId: options.orgId }); // 请求官方用量
      usage = parsed; // 记录成功结果
      source = url === USAGE_URL ? 'official' : 'custom'; // 标注来源
    } catch (error) { // 主来源失败
      errors.push(error instanceof Error ? error.message : String(error)); // 收集原因
      if (fallbackOrigin !== null || options.fallbackUrl) { // 配置了备用地址才尝试
        try { // 备用来源
          const parsed = await fetchUsage(apiKey, options.signal, { url: options.fallbackUrl, orgId: options.orgId }); // 请求备用用量
          usage = parsed; // 记录成功结果
          source = 'fallback'; // 标注备用来源
          origin = fallbackOrigin ?? origin; // 成功来源用于拼接页面地址
        } catch (fallbackError) { // 备用也失败
          errors.push(fallbackError instanceof Error ? fallbackError.message : String(fallbackError)); // 追加原因
        } // 结束备用异常
      } // 结束备用分支
    } // 结束主来源异常
  } else { // 没有 Key
    errors.push('还没有保存 OpenCode API Key，无法查询用量'); // 给出可行动提示
  } // 结束 Key 判断
  if (usage !== null) { // 只有成功读数才更新缓存与历史
    const history = appendUsageHistory(stored?.history, historyEntry(usage), MAX_USAGE_HISTORY); // 追加精简后的读数，供节奏分析估算换算价
    await writeUsage({ ...usage, source, history }, dir).catch(() => undefined); // 成功才覆盖缓存，写失败不影响返回
  } // 结束成功分支
  const current = usage ?? stored; // 本次或上次
  return { // 汇总结果
    windows: current?.windows ?? {}, // 三窗口额度
    fetchedAt: current?.fetchedAt ?? null, // 额度的时间
    stale: usage === null && current !== null, // 展示的是上次结果
    source: usage === null ? (current?.source ?? null) : source, // 数据来源
    origin, // 用于打开用量页的地址来源
    pageUrl: usagePageUrl(origin), // Console 页面地址
    errors, // 失败原因
    hasKey: apiKey.length > 0, // Key 状态
  }; // 结束汇总
} // 结束额度检查
