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
export { chunkMarkdown, IGNORED_DIRS, scanMarkdownFolder, scanMarkdownFolderAsync } from "./markdown.mjs";
export { openMemoryStore } from "./store.mjs";
