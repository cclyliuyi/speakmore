// 从口述文本中识别显式的“去笔记里找”语音指令，剥离口令套话只留下核心检索意图。

const LEAD_IN = /^(?:请|麻烦|劳驾|帮我|帮忙|你帮我|给我|先)*/;

const LOCATION_FIRST = new RegExp(
  `${LEAD_IN.source}(?:去|到|在)(?:我的|我)?(?:本地)?(?:笔记本|笔记库|笔记|知识库|历史记录|语音记录|记录)(?:里面|里|中)?(?:帮我)?(?:找一下|查一下|搜一下|搜索一下|检索一下|翻一下|看看|找找|查查|搜搜|找|查|搜)`,
);

const VERB_FIRST = new RegExp(
  `${LEAD_IN.source}(?:找一下|查一下|搜一下|搜索一下|检索一下|翻一下|找找|查查|搜搜|找|查|搜)(?:我|我的)?(?:本地)?(?:笔记本|笔记库|笔记|知识库|历史记录|语音记录|之前记的|之前说的|以前记的|以前说的)(?:里面|里|中)?`,
);

const QUERY_FILLER_PREFIX =
  /^(?:[,，。、：:；;？！?!\s]+|(?:有没有|是不是有|是否|关于|有关|跟|和|一下|点|一些|方面|内容|的东西|东西|的))+/;
const QUERY_TRAILING_PUNCT = /[,，。、：:；;？！?!\s]+$/;

/**
 * 判断一句听写成品是不是主动发起的“搜笔记”语音指令。
 * 普通句子只是顺带提到“我的笔记”不会误触发；必须满足前缀口令结构，且剥离口令词后剩余实质内容不少于 2 字。
 * @param {string} text
 * @returns {{ query: string, raw: string } | null}
 */
export function parseVoiceSearchCommand(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return null;

  // 若前面只有简单语气词或主语，允许先跳过，如“哎，去我的笔记里找一下…”
  const cleaned = raw.replace(/^(?:哎|嗯|那个|然后|对了)[,，\s]*/, "");
  const match = LOCATION_FIRST.exec(cleaned) ?? VERB_FIRST.exec(cleaned);
  if (!match) return null;

  let query = cleaned.slice(match[0].length);
  // 连续剥离“有没有 / 关于 / 一下”等衔接虚词，保留核心语义关键词与上下文约束
  let prev;
  do {
    prev = query;
    query = query.replace(QUERY_FILLER_PREFIX, "");
  } while (query !== prev);

  query = query.replace(QUERY_TRAILING_PUNCT, "").trim();
  if ([...query].length < 2) return null;

  return { query, raw };
}
