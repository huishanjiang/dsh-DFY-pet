/**
 * Host 侧的 Token 用量聚合。
 *
 * 数据来自 DSH 自己的会话日志：每次模型调用都会在 `assistant/message` 事件里
 * 记下 `data.usage`（inputTokens / cacheReadTokens / outputTokens / totalTokens）
 * 与 `data.message.source`（provider / model）。这里把这些事件汇总成
 * 「本日 / 本周 / 本月」三个周期，以及每个周期内各模型的用量。
 *
 * 关键点是去重：DSH 的「种子会话」（isSeeded）会把父会话的整段历史复制进子会话，
 * 父子两份日志里同一批事件各出现一次，直接相加会翻倍。日志里 `session/end-seed`
 * 事件标出了继承与自有的分界，据此可以只认领「自有事件」；但当父会话已被删除时，
 * 继承来的那段历史就没人认领了，这时必须由子会话代为计入，否则用量会凭空少一截。
 */

/** 三个统计周期的键，顺序即界面上的展示顺序。 */
export const TOKEN_PERIODS = ['day', 'week', 'month']; // 三个周期的键，顺序即展示顺序

/** 聚合结果的默认缓存时长：会话日志重放不便宜，短时间内重复请求直接复用缓存。 */
const DEFAULT_TTL_MS = 60_000; // 一分钟内重复请求直接复用缓存，避免反复重放日志

/** 超过这个天数的会话不再读取，避免历史会话把每次刷新拖慢。 */
const MAX_SESSION_AGE_DAYS = 120;

/** 任何聚合结果都只用到最近这些天的数据，更早的事件直接不读、不建记录。 */
const MAX_AGGREGATE_WINDOW_DAYS = 31; // 本月窗口 29 天，多留两天余量，零点边界也不会漏

/** 读取会话日志的并发上限：重叠文件读取的等待，同时避免一次性把全部日志读进内存。 */
const SESSION_READ_CONCURRENCY = 4; // 单线程只做调度，4 路并发足够掩住 I/O 延迟

/** 每个周期回溯的天数：本日=0、本周=6（周一到今天共 7 天）、本月=29。 */
const PERIOD_SPAN_DAYS = { day: 0, week: 6, month: 29 };

/** Intl 构造是这段代码最大的固定开销，按时区与用途缓存实例，避免逐条事件新建。 */
const FORMATTERS = new Map(); // 键：`用途|时区`
const FORMATTER_LIMIT = 48; // 正常只会出现个位数时区，超过上限整体清空即可

function formatterFor(kind, timeZone, options) { // 取（或建）一个可复用的格式化器
  const key = `${kind}|${timeZone}`; // 用途加时区唯一确定一个格式化器
  const hit = FORMATTERS.get(key); // 先查缓存
  if (hit !== undefined) return hit; // 命中就直接复用
  if (FORMATTERS.size >= FORMATTER_LIMIT) FORMATTERS.clear(); // 超出上限整体清空，避免无界增长
  const created = new Intl.DateTimeFormat(kind === 'date' ? 'en-CA' : 'en-US', options); // 按用途选一致的区域设置
  FORMATTERS.set(key, created); // 记入缓存
  return created; // 返回新实例
} // 结束格式化器缓存

/**
 * 把毫秒时间戳换算成指定时区的日历日期。
 * @param {number} ms - 毫秒时间戳。
 * @param {string} timeZone - IANA 时区名，例如 Asia/Shanghai。
 * @returns {{ y: number, m: number, d: number }} - 该时区下的年月日。
 */
export function localDate(ms, timeZone) { // 毫秒时间戳转指定时区的年月日
  const parts = formatterFor('date', timeZone, { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(ms)); // 取本地年月日各段
  const lookup = {}; // 段类型到取值的映射
  for (const part of parts) lookup[part.type] = part.value; // 逐段收集
  return { y: Number(lookup.year), m: Number(lookup.month), d: Number(lookup.day) }; // 返回年月日
}

/**
 * 把毫秒时间戳换算成指定时区的小时。
 * @param {number} ms - 毫秒时间戳。
 * @param {string} timeZone - IANA 时区名。
 * @returns {number} - 0 到 23 的小时数。
 */
export function localHour(ms, timeZone) { // 毫秒时间戳转指定时区的小时数
  const parts = formatterFor('hour', timeZone, { timeZone, hour12: false, hour: '2-digit' }).formatToParts(new Date(ms)); // 取本地小时
  const lookup = {}; // 段类型到取值的映射
  for (const part of parts) lookup[part.type] = part.value; // 逐段收集
  return Number(lookup.hour) % 24; // 返回小时数
}

/**
 * 求某个时区在给定瞬间相对 UTC 的偏移毫秒数。
 * @param {number} ms - 毫秒时间戳。
 * @param {string} timeZone - IANA 时区名。
 * @returns {number} - 偏移毫秒，东八区为 -8 小时。
 */
function zoneOffset(ms, timeZone) {
  const parts = formatterFor('offset', timeZone, { timeZone, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms)); // 取本地时间各段
  const lookup = {}; // 段类型到取值的映射
  for (const part of parts) lookup[part.type] = part.value; // 逐段收集
  const asUtc = Date.UTC(Number(lookup.year), Number(lookup.month) - 1, Number(lookup.day), Number(lookup.hour) % 24, Number(lookup.minute), Number(lookup.second)); // 把本地时间当作 UTC 拼出毫秒
  return asUtc - ms; // 与真实 UTC 的差值就是时区偏移
}

/**
 * 求指定时区里某个日历日期的零点时刻。
 * @param {{ y: number, m: number, d: number }} date - 日历日期。
 * @param {string} timeZone - IANA 时区名。
 * @returns {number} - 该日零点的毫秒时间戳。
 */
export function startOfLocalDate(date, timeZone) { // 求指定时区某个日历日期的零点时刻
  const base = Date.UTC(date.y, date.m - 1, date.d); // 先把日历日期当成 UTC 零点，得到一个初值
  let guess = base; // 当前猜测的零点时刻
  for (let round = 0; round < 3; round += 1) { // 最多校正三轮，跨夏令时也能收敛
    const offset = zoneOffset(guess, timeZone); // 该猜测时刻下的时区偏移
    const next = base - offset; // 用偏移修正出新的零点
    if (next === guess) break; // 已经收敛，无需继续
    guess = next; // 继续用新猜测
  } // 结束校正
  return guess; // 返回本地零点
}

/**
 * 在日历日期上加减天数，避免夏令时导致固定 24 小时步长偏移。
 * @param {{ y: number, m: number, d: number }} date - 起始日期。
 * @param {number} days - 要加的天数，可为负。
 * @returns {{ y: number, m: number, d: number }} - 结果日期。
 */
export function addCalendarDays(date, days) { // 在日历日期上加减天数，避开夏令时
  const shifted = new Date(Date.UTC(date.y, date.m - 1, date.d) + days * 86_400_000); // 按 UTC 做日历加减
  return { y: shifted.getUTCFullYear(), m: shifted.getUTCMonth() + 1, d: shifted.getUTCDate() }; // 转回年月日
}

function dateKeyOf(date) { // 把年月日拼成 YYYY-MM-DD 日期键
  return `${date.y}-${String(date.m).padStart(2, '0')}-${String(date.d).padStart(2, '0')}`; // 统一补零，各处点位键才对得上
} // 结束日期键

/**
 * 计算三个周期的起点。
 * @param {number} now - 当前毫秒时间戳。
 * @param {string} timeZone - IANA 时区名。
 * @returns {Record<string, { start: number, startDate: { y: number, m: number, d: number } }>} - 各周期的起点。
 */
export function periodBounds(now, timeZone) { // 计算本日/本周/本月的起点
  const today = localDate(now, timeZone); // 今天的日历日期
  const todayStart = startOfLocalDate(today, timeZone); // 今天零点的时刻
  // 星期几必须按「本地日历日期」算：本地零点的那个瞬间在东八区落在前一个 UTC 日，
  // 直接取 getUTCDay() 会把周一算成周日、周起点整整差一天。
  const weekday = new Date(Date.UTC(today.y, today.m - 1, today.d)).getUTCDay(); // 用日历日期本身求星期几
  const daysSinceMonday = (weekday + 6) % 7; // 距本周一过了几天
  const weekStartDate = addCalendarDays(today, -daysSinceMonday); // 本周一
  const monthStartDate = { y: today.y, m: today.m, d: 1 }; // 本月 1 号
  return { // 三个周期的起点
    day: { start: todayStart, startDate: today }, // 本日零点
    week: { start: startOfLocalDate(weekStartDate, timeZone), startDate: weekStartDate }, // 本周周一零点
    month: { start: startOfLocalDate(monthStartDate, timeZone), startDate: monthStartDate }, // 本月 1 号零点
  }; // 结束返回
}

/**
 * 造一个空的序列点位。
 * @param {string} key - 点的标识（小时序号或日期）。
 * @param {string} label - 界面上的标签。
 * @returns {object} - 空的点位。
 */
function emptyPoint(key, label) {
  return { key, label, input: 0, output: 0, cacheRead: 0, total: 0, calls: 0 }; // 各计数从零开始
}

/**
 * 造一个与所选周期匹配的时间序列：本日按小时，本周与本月按天。
 * 序列会补齐没有用量的时段，界面上才看得出空档。
 * @param {Array<object>} records - 扁平的用量记录。
 * @param {Array<string>} dateKeys - 与 records 一一对应的本地日期键，逐条换算只做一次。
 * @param {{ start: number, startDate: object }} bounds - 周期起点。
 * @param {{ period: string, timeZone: string, now: number }} options - 周期、时区与当前时刻。
 * @returns {{ unit: string, points: Array<object> }} - 序列单位与点位。
 */
function buildSeries(records, dateKeys, bounds, options) { // 用预计算好的日期键铺出该周期的序列
  const { period, timeZone, now } = options; // 解出周期、时区与当前时刻
  const points = []; // 序列点位
  const index = new Map(); // 点位键到点位对象的映射
  if (period === 'day') { // 本日按小时切：一天只有一根柱子看不出起伏
    for (let hour = 0; hour < 24; hour += 1) { // 铺满 24 个小时
      const point = emptyPoint(String(hour), `${hour}`); // 标签就是小时数
      points.push(point); // 依次加入
      index.set(point.key, point); // 登记索引
    } // 结束铺满
  } else { // 本周与本月按天切
    const today = localDate(now, timeZone); // 今天的日历日期
    let cursor = bounds.startDate; // 从周期起始日期开始
    for (let guard = 0; guard < 400; guard += 1) { // 最多铺 400 天，防御异常起点
      const key = dateKeyOf(cursor); // 日期键
      const point = emptyPoint(key, `${cursor.m}/${cursor.d}`); // 标签是月/日
      points.push(point); // 依次加入
      index.set(key, point); // 登记索引
      if (cursor.y === today.y && cursor.m === today.m && cursor.d === today.d) break; // 到今天为止
      cursor = addCalendarDays(cursor, 1); // 往后一天
    } // 结束铺日
  } // 结束切分方式
  for (let position = 0; position < records.length; position += 1) { // 逐条记录落到对应点位
    const record = records[position]; // 当前记录
    if (record.time < bounds.start) continue; // 周期起点之前的记录不计入
    if (period === 'day') { // 本日落到小时点位
      const point = index.get(String(localHour(record.time, timeZone))); // 按小时找点位；只有今天的记录会走到这里
      if (point === undefined) continue; // 找不到对应点位就跳过
      addToPoint(point, record); // 累加到该小时
    } else { // 本周与本月按日期找点位
      const point = index.get(dateKeys[position]); // 用预先算好的日期键，不再逐条做时区换算
      if (point === undefined) continue; // 找不到对应点位就跳过
      addToPoint(point, record); // 累加到该日期
    } // 结束点位类型
  } // 结束逐条落点
  return { unit: period === 'day' ? 'hour' : 'day', points }; // 返回序列
}

function addToPoint(point, record) { // 把一条记录累加到序列点位
  point.input += record.input; // 累加未缓存输入
  point.output += record.output; // 累加输出
  point.cacheRead += record.cacheRead; // 累加缓存读取
  point.total += record.total; // 累加总量
  point.calls += 1; // 累加调用次数
} // 结束点位累加

/**
 * 把若干条用量记录按模型与周期汇总。
 * @param {Array<object>} records - 扁平的用量记录。
 * @param {Array<string>} dateKeys - 与 records 一一对应的本地日期键。
 * @param {{ start: number, startDate: object }} bounds - 周期起点。
 * @param {{ period: string, timeZone: string, now: number }} options - 周期、时区与当前时刻。
 * @returns {object} - 该周期的汇总结果。
 */
function summarize(records, dateKeys, bounds, options) { // 按周期汇总总量、模型与时间序列
  const since = bounds.start; // 周期起点时刻
  const models = new Map(); // 模型键到计数的映射
  let input = 0; // 未缓存输入合计
  let output = 0; // 输出合计
  let cacheRead = 0; // 缓存读取合计
  let total = 0; // 总量合计
  let calls = 0; // 调用次数合计
  for (const record of records) { // 逐条记录累加
    if (record.time < since) continue; // 周期起点之前的记录不计入
    input += record.input; // 累加未缓存输入
    output += record.output; // 累加输出
    cacheRead += record.cacheRead; // 累加缓存读取
    total += record.total; // 累加总量
    calls += 1; // 累加调用次数
    const key = `${record.provider}::${record.model}`; // 模型键：提供方加模型名
    let bucket = models.get(key); // 该模型的累计桶
    if (bucket === undefined) { // 首次遇到这个模型
      bucket = { provider: record.provider, model: record.model, calls: 0, input: 0, output: 0, cacheRead: 0, total: 0 }; // 新建桶
      models.set(key, bucket); // 登记到映射里
    } // 结束首次判断
    bucket.calls += 1; // 累加该模型的调用次数
    bucket.input += record.input; // 累加该模型的未缓存输入
    bucket.output += record.output; // 累加该模型的输出
    bucket.cacheRead += record.cacheRead; // 累加该模型的缓存读取
    bucket.total += record.total; // 累加该模型的总量
  } // 结束逐条累加
  const modelList = [...models.values()].sort((a, b) => b.total - a.total); // 按总量降序
  for (const bucket of modelList) { // 补上占比
    bucket.share = total > 0 ? bucket.total / total : 0; // 该模型占本周期总量的比例
  } // 结束补占比
  const series = buildSeries(records, dateKeys, bounds, options); // 该周期自己的时间序列
  return { since, totals: { input, output, cacheRead, total, calls }, models: modelList, series }; // 返回该周期汇总
}

/**
 * 从一条会话日志里一次遍历抽出用量记录、继承分界与最后事件时间。
 * @param {Array<object>} events - 会话事件列表。
 * @param {number} since - 只保留这个时刻之后的用量记录；更早的聚合结果里也用不到。
 * @returns {{ rows: Array<object>, boundary: number, latest: number }} - 用量记录、分界序号与最后事件时间。
 */
function scanSession(events, since) { // 一次遍历同时取三样信息，避免逐份日志反复扫描
  const rows = []; // 抽出的用量记录
  let boundary = -1; // 默认没有继承
  let latest = 0; // 默认没有事件
  for (const event of events) { // 逐个事件检查
    if (event === null || typeof event !== 'object') continue; // 跳过异常事件
    if (typeof event.time === 'number' && event.time > latest) latest = event.time; // 更新最后事件时间
    if (event.type === 'session/end-seed') { // 继承分界标记
      if (typeof event.seq === 'number' && event.seq > boundary) boundary = event.seq; // 取最大的序号作为分界
      continue; // 分界事件不带用量
    } // 结束分界判断
    if (event.type !== 'assistant/message') continue; // 只有助手消息带用量
    const time = typeof event.time === 'number' ? event.time : 0; // 事件时间戳
    if (time < since) continue; // 早于聚合窗口的记录不建对象，省下内存与后续遍历
    const data = event.data; // 事件正文
    if (data === null || typeof data !== 'object') continue; // 跳过没有正文的
    const usage = data.usage; // 用量对象
    if (usage === null || typeof usage !== 'object') continue; // 没用量说明这步没真正调用模型
    const seq = typeof event.seq === 'number' ? event.seq : 0; // 事件序号：读全部会话之后再按父会话可读性裁剪
    const source = (data.message === null || typeof data.message !== 'object' ? {} : data.message.source) || {}; // 该步实际调用的供应商与模型
    const provider = typeof source.provider === 'string' ? source.provider : 'unknown'; // 供应商标识
    const model = typeof source.model === 'string' ? source.model : 'unknown'; // 模型标识
    const input = usage.inputTokens || 0; // 未命中缓存的输入 token
    const output = usage.outputTokens || 0; // 输出 token
    const cacheRead = usage.cacheReadTokens || 0; // 命中缓存读取的 token
    rows.push({ // 记一条用量
      seq, // 事件序号，供调用方按父会话是否计入来裁剪
      time, // 事件时间戳
      provider, // 供应商标识
      model, // 模型标识
      key: `${provider}::${model}`, // 预拼好的匹配键，供按模型筛选时免去重复拼接
      input, // 未命中缓存的输入 token
      output, // 输出 token
      cacheRead, // 命中缓存读取的 token
      total: usage.totalTokens || input + output + cacheRead, // 该次调用总量；缺字段时用三项之和兜底
    }); // 结束记录
  } // 结束逐事件检查
  return { rows, boundary, latest }; // 返回三样信息
} // 结束单份日志扫描

/**
 * 读取全部会话并按本日/本周/本月汇总 Token 用量。
 * options.period 指定时只算那个周期，并跳过仅供趋势图使用的每日序列。
 */
export async function collectTokenUsage(sessionQuery, options = {}) { // 读取全部会话并汇总 Token 用量
  const now = typeof options.now === 'number' ? options.now : Date.now(); // 当前时刻
  const timeZone = typeof options.timeZone === 'string' && options.timeZone.length > 0 ? options.timeZone : 'Asia/Shanghai'; // 统计时区
  const ttlMs = typeof options.ttlMs === 'number' ? options.ttlMs : DEFAULT_TTL_MS; // 缓存时长
  const force = options.force === true; // 是否跳过缓存
  const todayKey = localDate(now, timeZone); // 本地的今天：跨日之后缓存口径要变
  const cacheKey = `${timeZone}|${todayKey.y}-${String(todayKey.m).padStart(2, '0')}-${String(todayKey.d).padStart(2, '0')}`; // 与节奏分析的 dayKey 同一格式，两个面板才能共用缓存
  const scan = await collectUsageRows(sessionQuery, { now, ttlMs, force, cacheKey, lastActivity: options.lastActivity }); // 带缓存地重放会话日志，冷会话直接跳过
  const vendor = typeof options.vendor === 'string' ? options.vendor.trim() : ''; // 可选：只统计某个供应商
  const model = typeof options.model === 'string' ? options.model.trim() : ''; // 可选：只统计某个模型
  const rows = vendor.length > 0 || model.length > 0 // 带筛选时按供应商/模型过滤
    ? scan.rows.filter((row) => (vendor.length === 0 || row.provider === vendor) && (model.length === 0 || row.model === model)) // 精确匹配，避免同名模型串线
    : scan.rows; // 不筛选时直接用全部记录
  const bounds = periodBounds(now, timeZone); // 三个周期的起点
  const requestedPeriod = typeof options.period === 'string' && TOKEN_PERIODS.includes(options.period) ? options.period : ''; // 只算 UI 指定的那个周期
  const periodList = requestedPeriod.length > 0 ? [requestedPeriod] : TOKEN_PERIODS; // 单周期请求不必白算另外两个
  const needsDateKeys = periodList.some((period) => period !== 'day'); // 本周/本月序列与每日趋势才需要日期键
  const dateKeys = needsDateKeys ? rows.map((row) => dateKeyOf(localDate(row.time, timeZone))) : []; // 每条记录只做一次时区换算，各周期复用
  const periods = {}; // 各周期汇总
  for (const period of periodList) periods[period] = summarize(rows, dateKeys, bounds[period], { period, timeZone, now }); // 逐周期汇总，各自带上匹配的时间序列
  const daily = new Map(); // 日期到当日合计的映射
  if (requestedPeriod.length === 0) { // 只有全量请求才需要每日趋势，日气泡用不到
    for (let position = 0; position < rows.length; position += 1) { // 逐条记录归到日期
      const row = rows[position]; // 当前记录
      const key = dateKeys[position]; // 复用预先算好的日期键
      let bucket = daily.get(key); // 当天的合计桶
      if (bucket === undefined) { // 首次见到这天
        bucket = { day: key, input: 0, output: 0, cacheRead: 0, total: 0, calls: 0 }; // 新建桶
        daily.set(key, bucket); // 登记
      } // 结束首次判断
      bucket.input += row.input; // 累加当天未缓存输入
      bucket.output += row.output; // 累加当天输出
      bucket.cacheRead += row.cacheRead; // 累加当天缓存读取
      bucket.total += row.total; // 累加当天总量
      bucket.calls += 1; // 累加当天调用次数
    } // 结束按日归并
  } // 结束每日趋势分支
  const dailyList = [...daily.values()].sort((a, b) => (a.day < b.day ? -1 : 1)).slice(-30); // 按日期升序，只保留最近 30 天给界面画趋势
  return { // 组装返回结果
    fetchedAt: now, // 抓取时间
    timeZone, // 统计时区
    sessions: scan.sessions, // 会话统计
    periods, // 三个周期的汇总
    daily: dailyList, // 近 N 天的每日趋势
    spanDays: PERIOD_SPAN_DAYS, // 周期跨度说明，供界面标注
  }; // 结束组装
}

/**
 * 按需重放会话日志并返回全部用量记录，结果按「时区 + 本地日期」缓存，供各面板共用。
 * 同一口径的并发请求共享同一次重放；只有全部会话都读成功的重放才写入缓存，
 * 避免一次瞬时读失败把不完整数据缓存一分钟。
 * @param {object} sessionQuery - DSH 的会话查询服务。
 * @param {{ now?: number, ttlMs?: number, force?: boolean, cacheKey?: string, lastActivity?: Map<string, number> }} options - 当前时刻、缓存时长、是否跳过缓存、缓存键与各会话最近事件时间。
 * @returns {Promise<{ rows: Array<object>, sessions: object, scannedAt: number, cached: boolean }>} - 用量记录与扫描统计。
 */
export async function collectUsageRows(sessionQuery, options = {}) { // 复用会话日志重放，避免各面板各读一遍
  const now = typeof options.now === 'number' ? options.now : Date.now(); // 当前时刻
  const ttlMs = typeof options.ttlMs === 'number' ? options.ttlMs : DEFAULT_TTL_MS; // 缓存时长
  const force = options.force === true; // 是否跳过缓存
  const cacheKey = typeof options.cacheKey === 'string' ? options.cacheKey : 'default'; // 缓存分组键，口径不同的事件不能混用
  const activity = options.lastActivity instanceof Map ? options.lastActivity : null; // Host 记下的各会话最近事件时间，用来跳过冷会话
  const state = collectUsageRows.state; // 模块级缓存，跨请求复用
  if (!force && state.rows !== null && state.cacheKey === cacheKey && now - state.cachedAt < ttlMs) { // 命中新鲜缓存
    return { rows: state.rows, sessions: state.sessions, scannedAt: state.cachedAt, cached: true }; // 直接返回上次重放结果
  } // 结束缓存判断
  const pending = state.inflight; // 正在进行的重放任务
  if (!force && pending !== null && pending.cacheKey === cacheKey) { // 同一口径已有重放在跑
    return pending.promise; // 合并并发请求，不再多读一遍日志
  } // 结束并发合并
  state.generation += 1; // 每发起一次新重放就推进代号，晚到的旧结果不再覆盖缓存
  const generation = state.generation; // 本次重放的代号
  const task = scanUsageRows(sessionQuery, { now, cacheKey, activity, generation }); // 真正重放会话日志
  state.inflight = { cacheKey, promise: task }; // 登记在飞任务，供并发请求复用
  try { // 等待本次重放
    return await task; // 返回本次结果
  } finally { // 收尾
    if (state.inflight !== null && state.inflight.promise === task) state.inflight = null; // 只清掉自己登记的任务，避免误清后发的新任务
  } // 结束收尾
} // 结束并发调度

/**
 * 真正读取会话日志并整理用量记录；缓存写入只在这里完成。
 * @param {object} sessionQuery - DSH 的会话查询服务。
 * @param {{ now: number, cacheKey: string, activity: Map<string, number>|null, generation: number }} options - 本次重放参数。
 * @returns {Promise<{ rows: Array<object>, sessions: object, scannedAt: number, cached: boolean }>} - 用量记录与扫描统计。
 */
async function scanUsageRows(sessionQuery, options) { // 执行一次完整重放
  const { now, cacheKey, activity, generation } = options; // 解出本次重放参数
  const scanSince = now - MAX_AGGREGATE_WINDOW_DAYS * 86_400_000; // 聚合窗口起点：更早的记录任何面板都用不到
  const state = collectUsageRows.state; // 模块级缓存，跨请求复用
  const listed = await sessionQuery.listSessions(); // 列出全部逻辑会话，最新的在前
  const records = Array.isArray(listed) ? listed : []; // 归一成数组
  const listedIds = new Set(); // 已登记的会话 id 集合
  for (const record of records) { // 逐条登记
    const id = record?.header?.id; // 会话 id
    if (typeof id === 'string' && id.length > 0) listedIds.add(id); // 登记 id
  } // 结束登记
  const oldestAllowed = now - MAX_SESSION_AGE_DAYS * 86_400_000; // 允许读取的最老会话时间
  const pending = []; // 每个会话待裁剪的用量记录：父会话是否可读要等全部读完才知道
  const readableIds = new Set(); // 本次真正读成功的会话 id，用来判断父会话的继承段有没有别人认领
  let scanned = 0; // 实际读取的会话数
  let skipped = 0; // 跳过的会话数
  let failed = 0; // 读取失败的会话数
  const candidates = []; // 需要读取的会话：先一次性筛掉无效、过老与冷的
  for (const record of records) { // 逐个会话筛选
    const header = record?.header; // 会话头
    const id = header?.id; // 会话 id
    if (typeof id !== 'string' || id.length === 0) { // 没有可用 id
      skipped += 1; // 计入跳过
      continue; // 继续下一个
    } // 结束 id 检查
    const seen = activity !== null ? activity.get(id) : undefined; // Host 记下的最后事件时间
    if (typeof seen === 'number' && seen < scanSince) { // 活动表明确说窗口内没有新事件，重放也只会得到旧记录
      skipped += 1; // 计入跳过
      continue; // 直接跳过整份日志
    } // 结束活动时间判断
    const recentlyActive = typeof seen === 'number' && seen >= scanSince; // 窗口内确实有过新事件
    const createdAt = typeof header.createdAt === 'number' ? header.createdAt : 0; // 创建时间
    if (!recentlyActive && createdAt > 0 && createdAt < oldestAllowed) { // 只有确认最近没活跃才按创建时间跳过，旧会话被重新启用后仍要统计
      skipped += 1; // 计入跳过
      continue; // 继续下一个
    } // 结束时效检查
    candidates.push({ order: candidates.length, id, header }); // 记下原始顺序，输出保持稳定
  } // 结束会话筛选
  let cursor = 0; // 下一个待读会话下标，单线程下协程抢占也安全
  const workers = []; // 并发读取协程
  const workerCount = Math.min(SESSION_READ_CONCURRENCY, candidates.length); // 并发数不超过待读会话数
  for (let worker = 0; worker < workerCount; worker += 1) { // 启动固定数量的读取协程
    workers.push((async () => { // 每个协程不断领取下一个会话
      while (true) { // 取完为止
        const position = cursor; // 抢占当前下标
        cursor += 1; // 推进游标
        if (position >= candidates.length) return; // 没有更多会话
        const { order, id, header } = candidates[position]; // 当前会话
        let events = null; // 读到的会话事件
        let inheritedCount = 0; // 会话声明的继承事件条数
        try { // 读取会话日志
          const snapshot = await sessionQuery.readSession(id); // 重放整份日志
          events = Array.isArray(snapshot?.events) ? snapshot.events : []; // 归一成事件数组
          inheritedCount = typeof snapshot?.inheritedEventCount === 'number' ? snapshot.inheritedEventCount : 0; // 继承条数
        } catch (error) { // 读取失败
          failed += 1; // 计入失败
          continue; // 继续领取下一个会话
        } // 结束读取
        scanned += 1; // 计入已扫描
        readableIds.add(id); // 记下读成功的会话，后面据此判断父会话的继承段是否已被计入
        const scannedSession = scanSession(events, scanSince); // 一次遍历同时取出用量、分界与最后事件时间
        if (activity !== null && scannedSession.latest > 0) { // 回写本次观察到的最后事件时间，下次扫描可直接跳过冷会话
          activity.set(id, Math.max(activity.get(id) ?? 0, scannedSession.latest)); // 只往前推进，避免乱序把时间改小
        } // 结束活动时间回写
        pending.push({ // 先存下裁剪所需的信息，等全部会话读完再决定认领范围
          order, // 原始顺序，最后排序保证输出稳定
          id, // 会话 id
          parentId: typeof header.parentSession === 'string' ? header.parentSession : '', // 父会话 id
          boundary: scannedSession.boundary, // 日志里的继承分界序号，-1 表示没有标记
          inheritedCount, // 标记缺失时退回的继承条数
          rows: scannedSession.rows, // 整份日志的用量记录，只留聚合窗口内且带 seq
        }); // 结束收集
      } // 结束协程循环
    })()); // 立即开始
  } // 结束协程创建
  await Promise.all(workers); // 等全部读取结束
  pending.sort((left, right) => left.order - right.order); // 恢复原始会话顺序，结果稳定可复现
  const rows = []; // 裁剪后的全部用量记录
  for (const session of pending) { // 逐会话裁剪认领范围
    const parentListed = session.parentId.length > 0 && listedIds.has(session.parentId); // 父会话是否还在列表里
    // 父会话还在且这次读得动，继承段已经由父会话计入，只认自有事件；
    // 父会话被删或读不动时，继承段只有这一份副本，整段认领，否则用量会凭空少一截。
    const ownedByParent = parentListed && readableIds.has(session.parentId); // 继承段是否已由父会话计入
    const minSeq = ownedByParent // 只有父会话计入过才需要剔除继承段
      ? (session.boundary >= 0 ? session.boundary : (session.inheritedCount > 0 ? session.inheritedCount - 1 : -1)) // 优先用 end-seed 标记，缺失时退回继承条数
      : -1; // 没有父会话认领，整份日志都要算进来
    for (const row of session.rows) { // 逐条用量记录
      if (row.seq > minSeq) rows.push(row); // 只保留认领范围内的记录
    } // 结束记录筛选
  } // 结束裁剪
  const sessions = { listed: records.length, scanned, skipped, failed }; // 会话统计
  if (state.generation === generation) { // 本次仍是最新一次重放，才允许改缓存
    if (failed === 0) { // 全部会话都读成功才写缓存，避免缓存不完整结果
      state.rows = rows; // 写入缓存
      state.sessions = sessions; // 缓存会话统计
      state.cachedAt = now; // 记录缓存时间
      state.cacheKey = cacheKey; // 记录缓存口径
    } else { // 有会话读失败
      state.cachedAt = 0; // 让旧缓存立即失效，下次请求重新扫描
    } // 结束失败处理
  } // 结束代号判断
  return { rows, sessions, scannedAt: now, cached: false }; // 返回本次重放结果
} // 结束重放

/** 模块级缓存：跨面板复用同一次会话日志重放，并合并并发重放。 */
collectUsageRows.state = { rows: null, sessions: null, cachedAt: 0, cacheKey: '', inflight: null, generation: 0 }; // 缓存内容只放重放结果、会话统计与并发任务

/** 清空聚合缓存，供调试或强制刷新使用。 */
export function resetTokenUsageCache() { // 清空聚合缓存
  collectUsageRows.state.rows = null; // 丢掉缓存的用量记录
  collectUsageRows.state.sessions = null; // 丢掉会话统计
  collectUsageRows.state.cachedAt = 0; // 把缓存时间归零
  collectUsageRows.state.cacheKey = ''; // 清空缓存口径
  collectUsageRows.state.inflight = null; // 丢掉正在进行的任务引用
  collectUsageRows.state.generation += 1; // 推进代号，让还没跑完的旧重放不再回写缓存
}
