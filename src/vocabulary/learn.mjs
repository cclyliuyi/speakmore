import { normalizeTerm, termKey, termLength } from "./terms.mjs";

// 贴字后自动学习词典的纯逻辑模块：
// 1. 定位用户在粘贴后手动改写的那一段，排除追加续写、纯粹删字、只改标点空格或整句重写；
// 2. 在线下直接抽取完整人名（含复姓）与专有名词，在线时交给大模型抽取并严格校验返回值；
// 3. 确保绝不学进单字汉字、原文已有的词、无意义数字或标点，避免污染用户的个人词典。

const MAX_PASTED_LENGTH = 600;
const MAX_LEARNED_TERMS = 5;
const MAX_LEARNED_LENGTH = 32;
const MAX_REWRITE_RATIO = 0.6;

/** 中国常见单姓（覆盖绝大多数中文姓氏，用于把“章伟→张伟”“张唯→张伟”扩成完整人名，绝不学单字） */
const COMMON_SURNAMES = new Set(
  "赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜戚谢邹喻柏水窦章云苏潘葛奚范彭郎鲁韦昌马苗凤花方俞任袁柳酆鲍史唐费廉岑薛雷贺倪汤滕殷罗毕郝邬安常乐于时傅皮卞齐康伍余元卜顾孟平黄和穆萧尹姚邵湛汪祁毛禹狄米贝明臧计伏成戴谈宋茅庞熊纪舒屈项祝董梁杜阮蓝闵席季麻强贾路娄危江童颜郭梅盛林刁钟徐邱骆高夏蔡田樊胡凌霍虞万支柯昝管卢莫经房裘缪干解应宗丁宣贲邓郁单杭洪包诸左石崔吉钮龚程嵇邢滑裴陆荣翁荀羊於惠甄曲家封芮羿储靳汲邴糜松井段富巫乌焦巴弓牧隗山谷车侯宓蓬全郗班仰秋仲伊宫宁仇栾暴甘钭厉戎祖武符刘景詹束龙叶幸司韶郜黎蓟薄印宿白怀蒲邰从鄂索咸籍赖卓蔺屠蒙池乔阴郁胥能苍双闻莘党翟谭贡劳逄姬申扶堵冉宰郦雍郤璩桑桂濮牛寿通边扈燕冀郏浦尚农温别庄晏柴瞿阎充慕连茹习宦艾鱼容向古易慎戈廖庾终暨居衡步都耿满弘匡国文寇广禄阙东欧殳沃利蔚越夔隆师巩厍聂晁勾敖融冷訾辛阚那简饶空曾毋沙乜养鞠须丰巢关蒯相查后荆红游竺权逯盖益桓公万俟司马上官欧阳夏侯诸葛闻人东方赫连皇甫尉迟公羊澹台公冶宗政濮阳淳于单于太叔申屠公孙仲孙轩辕令狐钟离宇文长孙慕容鲜于闾丘司徒司空亓官司寇仉督子车颛孙端木巫马公西漆雕乐正壤驷公良拓跋夹谷宰父谷梁晋楚闫法汝鄢涂钦段干百里东郭南门呼延归海羊舌微生岳帅缑亢况后有琴梁丘左丘东门西门商牟佘佴伯赏南宫墨哈谯笪年爱阳佟第五言福"
    .replace(/\s+/g, "")
    .split(""),
);

const COMPOUND_SURNAMES = new Set([
  "欧阳",
  "太史",
  "端木",
  "上官",
  "司马",
  "东方",
  "独孤",
  "南宫",
  "万俟",
  "闻人",
  "夏侯",
  "诸葛",
  "尉迟",
  "公羊",
  "赫连",
  "澹台",
  "皇甫",
  "宗政",
  "濮阳",
  "公冶",
  "太叔",
  "申屠",
  "公孙",
  "慕容",
  "仲孙",
  "钟离",
  "长孙",
  "宇文",
  "司徒",
  "鲜于",
  "司空",
  "闾丘",
  "子车",
  "亓官",
  "司寇",
  "巫马",
  "公西",
  "颛孙",
  "壤驷",
  "公良",
  "漆雕",
  "乐正",
  "宰父",
  "谷梁",
  "拓跋",
  "夹谷",
  "轩辕",
  "令狐",
  "段干",
  "百里",
  "呼延",
  "东郭",
  "南门",
  "羊舌",
  "微生",
  "左丘",
  "西门",
  "第五",
  "淳于",
  "百里",
]);

/** 中文虚词、代词与高频界限字：切分中文词边界时遇到这些字就停 */
const CJK_BOUNDARY_CHARS = new Set(
  "的了是在和与跟给把被让向对从到去来就都也还又再很太更最不没别要会能可想说看听写做用将同及或但而并却只先刚已正曾那这你我他她它们谁哪什怎吗呢吧啊呀哦嗯请您咱",
);

/** 中文人名后紧跟的高频双字词前缀（防止“请张伟明天来”把“明”吞进人名） */
const FOLLOWING_TWO_CHAR_PREFIXES = new Set([
  "明天",
  "今天",
  "昨天",
  "上午",
  "下午",
  "晚上",
  "早上",
  "大家",
  "我们",
  "你们",
  "他们",
  "公司",
  "这里",
  "那里",
  "一下",
  "一起",
  "过来",
  "过去",
  "知道",
  "联系",
  "表示",
  "觉得",
  "认为",
  "已经",
  "可以",
  "应该",
  "需要",
  "如果",
  "因为",
  "所以",
  "但是",
  "而且",
  "或者",
  "然后",
  "现在",
]);

const HAN_CHAR = /^\p{Script=Han}$/u;
const PUNCT_OR_SPACE = /[\s\p{P}\p{S}]+/gu;
const TECH_CHAR = /[A-Za-z0-9._+-]/;
const HAS_ALPHA = /[A-Za-z]/;
const ONLY_DIGITS_OR_PUNCT = /^[\d\s\p{P}\p{S}]+$/u;
const CJK_CLOSING_TAG = /<\/(识别原文|用户修改后|原文)>/g;

const stripIgnored = (text) => text.replace(PUNCT_OR_SPACE, "");
const isAllHan = (text) => {
  const chars = [...text];
  return chars.length > 0 && chars.every((c) => HAN_CHAR.test(c));
};

/** 贴在已有英文词前后/中间补漏字母的拼写修正（如 Githb → GitHub），才允许无删字纯插入 */
function isIntraAsciiSpellingInsertion(span, editedChars) {
  if (!/^[A-Za-z]+$/.test(span.to)) return false;
  const prevIsAscii = span.start > 0 && /[A-Za-z]/.test(editedChars[span.start - 1]);
  const nextIsAscii = span.end < editedChars.length && /[A-Za-z]/.test(editedChars[span.end]);
  return prevIsAscii || nextIsAscii;
}

/** 判断某处改动是否属于纯补充插词（识别原文里根本没念过这部分字，非听写误识） */
function isPureInsertionSpan(span, editedChars) {
  if (stripIgnored(span.from) !== "" || stripIgnored(span.to) === "") return false;
  return !isIntraAsciiSpellingInsertion(span, editedChars);
}

function normalizeLineEndings(text) {
  return String(text ?? "").replace(/\r\n?/g, "\n");
}

/** 轻量编辑距离（按码点），用于判断是否整段重写及计算最小修改区间 */
function editDistance(a, b) {
  const x = [...a];
  const y = [...b];
  const m = x.length;
  const n = y.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i += 1) {
    const curr = new Array(n + 1);
    curr[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const cost = x[i - 1] === y[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = curr;
  }
  return prev[n];
}

/** 基于最长公共子序列计算前后文本的局部替换块，返回 { from, to, start, end }[]（下标均按码点算） */
function diffSpans(before, after) {
  const a = [...before];
  const b = [...after];
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ equal: true, char: b[j], afterIdx: j });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ equal: false, del: a[i], ins: "", afterIdx: j });
      i += 1;
    } else {
      ops.push({ equal: false, del: "", ins: b[j], afterIdx: j });
      j += 1;
    }
  }
  while (i < m) ops.push({ equal: false, del: a[i++], ins: "", afterIdx: j });
  while (j < n) ops.push({ equal: false, del: "", ins: b[j++], afterIdx: j - 1 });

  const spans = [];
  let cur = null;
  for (const op of ops) {
    if (op.equal) {
      if (cur) {
        spans.push(cur);
        cur = null;
      }
      continue;
    }
    if (!cur) {
      cur = {
        from: op.del,
        to: op.ins,
        start: op.afterIdx,
        end: op.ins ? op.afterIdx + 1 : op.afterIdx,
      };
    } else {
      cur.from += op.del;
      cur.to += op.ins;
      if (op.ins) cur.end = op.afterIdx + 1;
    }
  }
  if (cur) spans.push(cur);
  return spans;
}

/**
 * 根据贴字前文本锚点与粘贴文本，定位用户手动编辑后的对应片段。
 * 遇到无改动、纯粹追加续写、纯粹删减、只改标点空格或整句大幅重写时返回 null。
 * @param {string} beforeText 粘贴前在粘贴段之前的文字（取尾端作锚点）
 * @param {string} pastedText 本次粘贴进输入框的原文字
 * @param {string} currentText 编辑稳定后输入框里的文字（通常为光标前+选区+光标后）
 * @param {string} [afterText] 粘贴后紧跟在粘贴段之后的锚点文字
 */
export function locateEditedSegment(beforeText, pastedText, currentText, afterText = "") {
  const pasted = normalizeLineEndings(pastedText).trim();
  const current = normalizeLineEndings(currentText);
  const before = normalizeLineEndings(beforeText);
  const after = normalizeLineEndings(afterText);

  if (pasted.length < 2 || pasted.length > MAX_PASTED_LENGTH || current.trim() === "") return null;

  const anchor = before.slice(-40);
  let regionStart = 0;
  if (anchor.length > 0) {
    const pos = current.lastIndexOf(anchor);
    if (pos !== -1) {
      regionStart = pos + anchor.length;
    } else if (anchor.length >= 6) {
      const sub = anchor.slice(-6);
      const subPos = current.lastIndexOf(sub);
      if (subPos !== -1) regionStart = subPos + sub.length;
      else return null;
    } else {
      return null;
    }
  }

  let regionEnd = current.length;
  const tailAnchor = after.slice(0, 40);
  if (tailAnchor.length >= 2) {
    const tailPos = current.indexOf(tailAnchor, regionStart);
    if (tailPos !== -1) regionEnd = tailPos;
  }

  const editedSegment = current.slice(regionStart, regionEnd).trim();
  if (editedSegment === "" || editedSegment === pasted) return null;
  // 纯粹在末尾接着往下打下一句话：并没有改前面贴出来的识别结果
  if (editedSegment.startsWith(pasted)) return null;
  // 纯粹删掉一部分字（没有新写任何纠正内容）：可能是口误多说了几个字，不当成新词
  if (pasted.includes(editedSegment)) return null;
  // 只改了标点、大小写、空白：按中文和英文区别对待，全标点空白变动不算新词
  if (stripIgnored(editedSegment) === stripIgnored(pasted)) return null;

  const maxLen = Math.max([...pasted].length, [...editedSegment].length);
  const ratio = editDistance(pasted, editedSegment) / maxLen;
  if (ratio > MAX_REWRITE_RATIO) return null;

  const spans = diffSpans(pasted, editedSegment);
  const meaningful = spans.some((s) => stripIgnored(s.to) !== "" || stripIgnored(s.from) !== "");
  if (!meaningful) return null;
  // 纯补充插字（例如把“匹配”前头补上“语义”变成“语义匹配”）说明识别原文没念错；
  // 句中纯删字（例如退格删掉错词、正在拼音选词）则尚未完成修改，避免过早结算并提前结束观察
  const editedChars = [...editedSegment];
  const hasDeletedSource = spans.some((s) => stripIgnored(s.from) !== "");
  const hasInsertedTarget = spans.some((s) => stripIgnored(s.to) !== "");
  const hasReplacement =
    (hasDeletedSource && hasInsertedTarget) ||
    spans.some((s) => stripIgnored(s.to) !== "" && isIntraAsciiSpellingInsertion(s, editedChars));
  if (!hasReplacement) return null;

  return {
    pastedText: pasted,
    editedSegment,
    replacements: spans,
  };
}

function validCandidateTerm(raw, pastedText) {
  const term = normalizeTerm(raw);
  if (!term) return null;
  const len = termLength(term);
  if (len < 2 || len > MAX_LEARNED_LENGTH) return null;
  if (ONLY_DIGITS_OR_PUNCT.test(term)) return null;
  if (isAllHan(term) && len < 2) return null;
  // 必须是改后文本里真实出现的原串，且不能原本就已经一模一样出现在识别结果里
  if (!raw) return null;
  if (pastedText.includes(term)) return null;
  return term;
}

const HAN_SEGMENTER =
  typeof Intl?.Segmenter === "function" ? new Intl.Segmenter("zh-CN", { granularity: "word" }) : null;

/** 利用中文分词边界抽取包含修改点的 2–4 字同音纠错词（如“次[时→世]代→次世代”、“语[意→义]→语义”） */
function extractSingleCharHomophoneTerm(edited, span) {
  const fromChars = [...span.from];
  const toChars = [...span.to];
  if (fromChars.length !== 1 || toChars.length !== 1) return null;
  if (!HAN_CHAR.test(fromChars[0]) || !HAN_CHAR.test(toChars[0])) return null;
  if (CJK_BOUNDARY_CHARS.has(fromChars[0]) || CJK_BOUNDARY_CHARS.has(toChars[0])) return null;

  if (!HAN_SEGMENTER) return null;
  const tokens = [];
  let cpIdx = 0;
  for (const seg of HAN_SEGMENTER.segment(edited)) {
    const chars = [...seg.segment];
    tokens.push({ text: seg.segment, chars, start: cpIdx, end: cpIdx + chars.length });
    cpIdx += chars.length;
  }
  const hitIdx = tokens.findIndex((t) => t.start <= span.start && t.end >= span.end);
  if (hitIdx === -1) return null;

  const hit = tokens[hitIdx];
  let candidate = null;
  if (hit.chars.length >= 2 && hit.chars.length <= 4 && hit.chars.every((c) => HAN_CHAR.test(c))) {
    candidate = hit.text;
  } else if (hit.chars.length === 1 && HAN_CHAR.test(hit.text) && !CJK_BOUNDARY_CHARS.has(hit.text)) {
    // 部分双字/三字新词在 ICU 中会拆成连续单字（如“语”“义”），仅合并紧邻的非虚词单字
    let l = hitIdx;
    let r = hitIdx + 1;
    while (
      l > 0 &&
      tokens[l - 1].chars.length === 1 &&
      HAN_CHAR.test(tokens[l - 1].text) &&
      !CJK_BOUNDARY_CHARS.has(tokens[l - 1].text) &&
      r - (l - 1) <= 4
    ) {
      l -= 1;
    }
    while (
      r < tokens.length &&
      tokens[r].chars.length === 1 &&
      HAN_CHAR.test(tokens[r].text) &&
      !CJK_BOUNDARY_CHARS.has(tokens[r].text) &&
      r + 1 - l <= 4
    ) {
      r += 1;
    }
    const merged = tokens
      .slice(l, r)
      .map((t) => t.text)
      .join("");
    if ([...merged].length >= 2) candidate = merged;
  }

  if (!candidate) return null;
  const candChars = [...candidate];
  if (candChars.length < 2 || candChars.length > 4) return null;
  if (FOLLOWING_TWO_CHAR_PREFIXES.has(candidate) || candChars.every((c) => CJK_BOUNDARY_CHARS.has(c))) return null;
  return candidate;
}

/** 围绕一个中文改动区间按姓氏/词边界扩展；onlySurname=true 时仅抽取完整中文人名或高置信同音单字纠错词 */
function expandCjkTerm(chars, span, { onlySurname = false, edited = "" } = {}) {
  if (span.to === "" || !isAllHan(span.to)) return null;
  const start = span.start;
  const end = span.end;

  // 1. 复姓 + 1–2 字名（既覆盖“司马意→司马懿”，也覆盖“欧羊修→欧阳修”）
  for (const offset of [-2, -1, 0]) {
    const s = start + offset;
    if (s < 0 || s + 2 > chars.length) continue;
    const two = chars[s] + chars[s + 1];
    if (!COMPOUND_SURNAMES.has(two)) continue;
    let e = Math.max(end, s + 3);
    if (
      e < chars.length &&
      HAN_CHAR.test(chars[e]) &&
      !CJK_BOUNDARY_CHARS.has(chars[e]) &&
      !FOLLOWING_TWO_CHAR_PREFIXES.has(chars[e] + (chars[e + 1] ?? ""))
    ) {
      if (end > s + 3) e = end;
    }
    if (s <= start && e >= end && e - s >= 3 && e - s <= 4) {
      return chars.slice(s, e).join("");
    }
  }

  // 2. 单姓 + 1–2 字名（覆盖“章伟→张伟”、“张唯→张伟”、“李晓龙”这类修改）
  for (const offset of [-2, -1, 0]) {
    const s = start + offset;
    if (s < 0 || s >= chars.length) continue;
    if (!COMMON_SURNAMES.has(chars[s])) continue;
    // 修改发生在姓之后第 1–2 个字，或直接替换了姓氏本身
    const afterStart = s + 1;
    if (afterStart >= chars.length || !HAN_CHAR.test(chars[afterStart])) continue;
    if (CJK_BOUNDARY_CHARS.has(chars[afterStart])) continue;
    if (end - s > 4) continue;
    let e = Math.max(end, s + 2);
    // 如果是 3 字名（改了最后一个字，或中间字后仍有单字且不构成常见后续双字词），适度保留 3 字名
    if (
      e < chars.length &&
      e - s === 2 &&
      end <= s + 2 &&
      offset === -1 &&
      !CJK_BOUNDARY_CHARS.has(chars[e]) &&
      !FOLLOWING_TWO_CHAR_PREFIXES.has(chars[e] + (chars[e + 1] ?? "")) &&
      HAN_CHAR.test(chars[e]) &&
      HAN_CHAR.test(chars[s + 1]) &&
      // 只有下一字后面紧跟虚词/标点/结尾时，才当成三字人名，避免“请张伟来”把动词“来”吞进来
      (e + 1 >= chars.length || !HAN_CHAR.test(chars[e + 1]) || CJK_BOUNDARY_CHARS.has(chars[e + 1]))
    ) {
      e += 1;
    }
    if (s <= start && e >= end && e - s >= 2 && e - s <= 3) {
      return chars.slice(s, e).join("");
    }
  }

  // 3. 单字同音/近音替换（如 次时代→次世代、语意→语义），借分词边界精确切出 2–4 字词
  const homophoneTerm = edited ? extractSingleCharHomophoneTerm(edited, span) : null;
  if (homophoneTerm) return homophoneTerm;

  if (onlySurname) return null;

  // 3. 一般中文专有词：沿非虚词非标点边界向两侧扩展（最多 8 字）
  let left = start;
  let right = end;
  while (left > 0 && HAN_CHAR.test(chars[left - 1]) && !CJK_BOUNDARY_CHARS.has(chars[left - 1]) && right - left < 8) {
    left -= 1;
  }
  while (
    right < chars.length &&
    HAN_CHAR.test(chars[right]) &&
    !CJK_BOUNDARY_CHARS.has(chars[right]) &&
    right - left < 8
  ) {
    right += 1;
  }
  const candidate = chars.slice(left, right).join("");
  return [...candidate].length >= 2 ? candidate : null;
}

function collectLocalTerms(pastedText, editedSegment, { onlyHighConfidence = false } = {}) {
  const pasted = normalizeLineEndings(pastedText).trim();
  const edited = normalizeLineEndings(editedSegment).trim();
  if (!pasted || !edited || pasted === edited) return [];

  const spans = diffSpans(pasted, edited);
  const chars = [...edited];
  const found = [];
  const seen = new Set();

  const pushTerm = (candidate) => {
    const clean = validCandidateTerm(candidate, pasted);
    if (!clean || !edited.includes(clean)) return;
    const key = termKey(clean);
    if (seen.has(key)) return;
    seen.add(key);
    found.push(clean);
  };

  for (const span of spans) {
    if (!span.to || stripIgnored(span.to) === "") continue;
    if (isPureInsertionSpan(span, chars)) continue;

    // 检查是不是落在了英文/数字/技术词上（含混排替换如“瑞艾克特→React”“Speakmore→SpeakMore”“Claude→Carbon”）
    const touchesTech =
      [...span.to].some((c) => TECH_CHAR.test(c)) ||
      (span.start > 0 && TECH_CHAR.test(chars[span.start - 1])) ||
      (span.end < chars.length && TECH_CHAR.test(chars[span.end]));

    if (touchesTech) {
      let left = span.start;
      let right = span.end;
      while (left > 0 && TECH_CHAR.test(chars[left - 1])) left -= 1;
      while (right < chars.length && TECH_CHAR.test(chars[right])) right += 1;
      const token = chars.slice(left, right).join("");
      if (HAS_ALPHA.test(token)) {
        pushTerm(token);
        if (found.length >= MAX_LEARNED_TERMS) break;
        continue;
      }
    }

    if ([...span.to].some((c) => HAN_CHAR.test(c))) {
      const term = expandCjkTerm(chars, span, { onlySurname: onlyHighConfidence, edited });
      if (term) pushTerm(term);
    }

    if (found.length >= MAX_LEARNED_TERMS) break;
  }

  return found;
}

/**
 * 纯本地启发式抽取（用于离线隐私模式，以及在线模型失败/超时时的兜底）。
 * @param {string} pastedText
 * @param {string} editedSegment
 * @returns {string[]}
 */
export const extractTermsLocal = (pastedText, editedSegment) => collectLocalTerms(pastedText, editedSegment);

/**
 * 高置信度本地兜底抽取：提取明确被改过的英文/数字技术词、完整中文姓名，以及单字同音替换词（如 次时代→次世代）。
 * 当在线模型过于保守返回 [] 时用来补漏。
 */
export const extractHighConfidenceLocal = (pastedText, editedSegment) =>
  collectLocalTerms(pastedText, editedSegment, { onlyHighConfidence: true });

export const LEARN_SYSTEM_PROMPT = `你是语音输入法词典学习助手。用户在粘贴语音识别结果后手动改了几处地方，你要对比“识别原文”和“用户修改后”，只提取真正属于“语音识别误识（同音、近音、中英音译、拼写偏误）”且值得放进个人词典的词条（不仅限于人名、品牌/产品名，也包括任何被语音同音/近音识别错的术语、专名与高频词汇，如 次时代→次世代、语意→语义）。

必须严格遵守以下规则：
1. 只有当“识别原文”里有对应片段被替换掉，且“用户修改后”与被换掉的片段发音相近/同音/音译或拼写误识（如 次时代→次世代、语意→语义、玉老师→于老师、画梅太→华镁钛、错误音射→错误映射、章伟→张伟、K metal→Kymeta、Adobe→Anthropic、Claude→Carbon），才提取改后的词条。
2. 中文人名必须连姓带名完整提取（如 章伟→张伟 提取“张伟”，司马意→司马懿 提取“司马懿”），绝不提取单字。
3. 英文词、品牌名、代码/框架名保留正确大小写（如 GitHub、TypeScript、SpeakMore、Carbon、Neon）。
4. 【严禁提取】纯补充/漏说后手动插入的词（原文里根本没念过那几个字，如 匹配→语义匹配、开会→下午开会、系统→本地系统）。
5. 【严禁提取】用户自己改写表达/换用含义完全不同的近义或不同词（语音发音差异很大、非识别错误，如 测试→验证、方案→思路、不错→很好、删掉重写等）。
6. 只改了标点、语气词、语法措辞或末尾接着新打的普通句子时，返回空数组 []。
7. 只输出一个 JSON 字符串数组（如 ["次世代", "Carbon", "张伟"]），不要任何解释、前后缀或 Markdown 标题。`;

export function learnUserInput({ pastedText, editedSegment }) {
  const safePasted = normalizeLineEndings(pastedText).replace(CJK_CLOSING_TAG, "<\\/$1>");
  const safeEdited = normalizeLineEndings(editedSegment).replace(CJK_CLOSING_TAG, "<\\/$1>");
  return `<识别原文>\n${safePasted}\n</识别原文>\n<用户修改后>\n${safeEdited}\n</用户修改后>\n\n按规则输出 JSON 字符串数组：`;
}

/**
 * 解析并严格校验大模型返回的新词：必须原样出现在改后片段、不在原文中、不是单字汉字、不与已有词典重复。
 * @param {string} rawOutput
 * @param {{ pastedText: string, editedSegment: string, existingTerms?: readonly string[] }} context
 * @returns {string[]}
 */
export function parseLearnedTerms(rawOutput, { pastedText, editedSegment, existingTerms = [] }) {
  const text = String(rawOutput ?? "").trim();
  if (!text) return [];
  const unfenced = text
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```$/i, "")
    .trim();
  const start = unfenced.indexOf("[");
  const end = unfenced.lastIndexOf("]");
  if (start === -1 || end <= start) return [];

  let parsed;
  try {
    parsed = JSON.parse(unfenced.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const pasted = normalizeLineEndings(pastedText);
  const edited = normalizeLineEndings(editedSegment);
  const existingKeys = new Set(existingTerms.map((t) => termKey(normalizeTerm(t))));
  const results = [];
  const seen = new Set();

  for (const item of parsed) {
    if (typeof item !== "string") continue;
    const clean = validCandidateTerm(item, pasted);
    if (!clean || !edited.includes(clean)) continue;
    const key = termKey(clean);
    if (existingKeys.has(key) || seen.has(key)) continue;
    seen.add(key);
    results.push(clean);
    if (results.length >= MAX_LEARNED_TERMS) break;
  }

  return results;
}

/**
 * 在用户词典已有词条（含受保护的前 20 位热词）中，找出这次修改明确纠正命中的词，
 * 让“词典里本来就有、但这次又识别错并被用户改对”的词同样生成错词映射对并提示用户。
 * @param {string} pastedText
 * @param {string} editedSegment
 * @param {readonly string[]} existingTerms
 * @returns {string[]}
 */
export function extractExistingVocabMatches(pastedText, editedSegment, existingTerms = []) {
  const pasted = normalizeLineEndings(pastedText).trim();
  const edited = normalizeLineEndings(editedSegment).trim();
  if (!pasted || !edited || pasted === edited || !Array.isArray(existingTerms) || existingTerms.length === 0) {
    return [];
  }

  const editedChars = [...edited];
  const changedSpans = diffSpans(pasted, edited).filter(
    (s) => stripIgnored(s.to) !== "" && !isPureInsertionSpan(s, editedChars),
  );
  if (changedSpans.length === 0) return [];

  const pastedKey = termKey(pasted);
  const matched = [];
  const seen = new Set();

  // UTF-16 下标转成码点下标，与 diffSpans 返回区间口径一致
  const codepointOffset = (utf16Index) => [...edited.slice(0, utf16Index)].length;

  const overlapsDiff = (utf16Pos, canonical) => {
    const start = codepointOffset(utf16Pos);
    const end = start + [...canonical].length;
    return changedSpans.some((s) => s.end > start && s.start < end);
  };

  for (const raw of existingTerms) {
    const term = normalizeTerm(raw);
    if (!term) continue;
    const len = termLength(term);
    if (len < 2 || len > MAX_LEARNED_LENGTH || ONLY_DIGITS_OR_PUNCT.test(term)) continue;

    const key = termKey(term);
    if (seen.has(key)) continue;
    // 识别原文里已经原样写对了（不区分大小写/全半角）就不算此次改出来的词
    if (pastedKey.includes(key)) continue;

    const hasTech = [...term].some((c) => TECH_CHAR.test(c));
    let hit = false;
    if (hasTech) {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`(?<![A-Za-z0-9._+-])${escaped}(?![A-Za-z0-9._+-])`, "gi");
      for (const m of edited.matchAll(re)) {
        if (overlapsDiff(m.index, m[0])) {
          hit = true;
          break;
        }
      }
    } else {
      let fromIdx = 0;
      while (fromIdx < edited.length) {
        const pos = edited.indexOf(term, fromIdx);
        if (pos === -1) break;
        if (overlapsDiff(pos, term)) {
          hit = true;
          break;
        }
        fromIdx = pos + term.length;
      }
    }

    if (!hit) continue;
    seen.add(key);
    matched.push(term);
    if (matched.length >= MAX_LEARNED_TERMS) break;
  }

  return matched;
}

/**
 * 把学到的“改后正确词”反向对齐回“识别原文里的误识别片段”，生成 { from, to } 易错映射对。
 * @param {string} pastedText 识别出来的原文
 * @param {string} editedSegment 用户改对后的对应片段
 * @param {readonly string[]} learnedTerms 本次学到的正确词列表
 * @returns {{ from: string, to: string }[]}
 */
export function alignCorrectionPairs(pastedText, editedSegment, learnedTerms) {
  const pasted = normalizeLineEndings(pastedText).trim();
  const edited = normalizeLineEndings(editedSegment).trim();
  if (!pasted || !edited || !Array.isArray(learnedTerms) || learnedTerms.length === 0) return [];

  const a = [...pasted];
  const b = [...edited];
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  // 把 edited 下标对齐到 pasted 下标区间：b[j] 落在替换区间时，取前后最近相等字符夹出的 pasted 区间
  const spans = [];
  let i = 0;
  let j = 0;
  let cur = null;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      if (cur) {
        spans.push(cur);
        cur = null;
      }
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      cur ??= { aStart: i, aEnd: i, bStart: j, bEnd: j };
      i += 1;
      cur.aEnd = i;
    } else {
      cur ??= { aStart: i, aEnd: i, bStart: j, bEnd: j };
      j += 1;
      cur.bEnd = j;
    }
  }
  if (i < m || j < n) {
    cur ??= { aStart: i, aEnd: i, bStart: j, bEnd: j };
    cur.aEnd = m;
    cur.bEnd = n;
    spans.push(cur);
  } else if (cur) {
    spans.push(cur);
  }

  // 对英文/技术词，只向两侧延展连续技术字符；中间可保留已跨过的单个空格拆词（如 "K metal" → "Kymeta"）
  const expandTechEdges = (start, end) => {
    let left = start;
    let right = end;
    while (left > 0 && TECH_CHAR.test(a[left - 1])) left -= 1;
    while (right < m && TECH_CHAR.test(a[right])) right += 1;
    return normalizeTerm(a.slice(left, right).join(""));
  };

  // 纯中文且对齐窗口不足 2 字时，才按标点/边界字延展，避免把"联系章伟"整体吞入
  const expandHanEdges = (start, end, targetLen) => {
    let left = start;
    let right = end;
    const cap = Math.max(2, Math.min(6, targetLen + 1));
    while (left > 0 && HAN_CHAR.test(a[left - 1]) && !CJK_BOUNDARY_CHARS.has(a[left - 1]) && right - left < cap) {
      left -= 1;
    }
    while (right < m && HAN_CHAR.test(a[right]) && !CJK_BOUNDARY_CHARS.has(a[right]) && right - left < cap) {
      right += 1;
    }
    return normalizeTerm(a.slice(left, right).join(""));
  };

  const pairs = [];
  const seenFrom = new Set();

  for (const rawTo of learnedTerms) {
    const to = validCandidateTerm(rawTo, pasted);
    if (!to) continue;
    const toChars = [...to];
    const bPos = edited.indexOf(to);
    if (bPos === -1) continue;
    // 转成码点下标
    const bStartIdx = [...edited.slice(0, bPos)].length;
    const bEndIdx = bStartIdx + toChars.length;

    const overlapping = spans.filter((s) => s.bEnd > bStartIdx && s.bStart < bEndIdx);
    if (overlapping.length === 0) continue;
    const hasTech = toChars.some((ch) => TECH_CHAR.test(ch));
    // 若改动全都是无替换来源的纯插入（如 匹配 → 语义匹配），不生成误识映射对（英文词内拼写补漏如 Githb → GitHub 除外）
    const hasReplacedSource = overlapping.some(
      (s) =>
        s.aEnd > s.aStart ||
        (hasTech &&
          isIntraAsciiSpellingInsertion(
            { from: "", to: b.slice(s.bStart, s.bEnd).join(""), start: s.bStart, end: s.bEnd },
            b,
          )),
    );
    if (!hasReplacedSource) continue;

    const first = overlapping[0];
    const last = overlapping[overlapping.length - 1];
    // 将候选词两端未被改写、直接沿用原文的相等前/后缀一并夹回源跨度（如 "章伟" → "张伟"）
    const prefixMatch = first.bStart > bStartIdx ? first.bStart - bStartIdx : 0;
    const suffixMatch = last.bEnd < bEndIdx ? bEndIdx - last.bEnd : 0;
    const aStart = Math.max(0, first.aStart - prefixMatch);
    const aEnd = Math.min(m, last.aEnd + suffixMatch);

    let from = hasTech ? expandTechEdges(aStart, aEnd) : normalizeTerm(a.slice(aStart, aEnd).join(""));

    if (!from || termLength(from) < 2) {
      from = hasTech ? expandTechEdges(aStart, aEnd) : expandHanEdges(aStart, aEnd, toChars.length);
    }

    if (!from) continue;
    const fromLen = termLength(from);
    if (fromLen < 2 || fromLen > MAX_LEARNED_LENGTH) continue;
    if (ONLY_DIGITS_OR_PUNCT.test(from)) continue;
    if (isAllHan(from) && fromLen < 2) continue;
    if (!pasted.includes(from)) continue;
    if (termKey(from) === termKey(to)) continue;
    const key = termKey(from);
    if (seenFrom.has(key)) continue;
    seenFrom.add(key);
    pairs.push({ from, to });
  }

  return pairs;
}
