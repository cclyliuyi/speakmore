export {
  buildComparePrompt,
  compareResonance,
  formatRelativeAge,
  localCompareFallback,
  summarizeCapsule,
} from "./compare.mjs";
export {
  cosineSimilarity,
  createEmbedder,
  decodeVector,
  encodeVector,
  extractTerms,
  hybridScore,
  LOCAL_EMBED_DIM,
  LOCAL_EMBED_MODEL,
  localEmbed,
} from "./embedder.mjs";
export { chunkMarkdown, IGNORED_DIRS, scanMarkdownFolder } from "./markdown.mjs";
export { openMemoryStore } from "./store.mjs";
