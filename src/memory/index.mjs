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
  testCloudEmbedding,
} from "./embedder.mjs";
export { focusExcerpt } from "./excerpt.mjs";
export { parseVoiceSearchCommand } from "./intent.mjs";
export { chunkMarkdown, IGNORED_DIRS, scanMarkdownFolder, scanMarkdownFolderAsync } from "./markdown.mjs";
export {
  DEFAULT_CLOUD_THRESHOLD,
  DEFAULT_LOCAL_THRESHOLD,
  DEFAULT_MEMORY_THRESHOLD,
  MEMORY_THRESHOLD_VALUES,
  MEMORY_THRESHOLDS,
  openMemoryStore,
  thresholdFor,
} from "./store.mjs";
