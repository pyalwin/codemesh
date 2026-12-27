/**
 * Language registry mapping file extensions to Tree-sitter grammars.
 * Fixes the v1 bug where `.tsx` shared `name: "typescript"` and never loaded `mod.tsx`.
 */

export interface LanguageConfig {
  name: string;
  extensions: string[];
  grammarPackage: string;
}

const LANGUAGE_CONFIGS: LanguageConfig[] = [
  { name: "typescript", extensions: [".ts", ".mts", ".cts"], grammarPackage: "tree-sitter-typescript" },
  { name: "tsx", extensions: [".tsx"], grammarPackage: "tree-sitter-typescript" },
  { name: "javascript", extensions: [".js", ".jsx", ".mjs", ".cjs"], grammarPackage: "tree-sitter-javascript" },
  { name: "python", extensions: [".py", ".pyi"], grammarPackage: "tree-sitter-python" },
  { name: "go", extensions: [".go"], grammarPackage: "tree-sitter-go" },
  { name: "rust", extensions: [".rs"], grammarPackage: "tree-sitter-rust" },
  { name: "java", extensions: [".java"], grammarPackage: "tree-sitter-java" },
  { name: "c", extensions: [".c", ".h"], grammarPackage: "tree-sitter-c" },
  { name: "cpp", extensions: [".cpp", ".cc", ".cxx", ".hpp", ".hh"], grammarPackage: "tree-sitter-cpp" },
];

const extensionMap = new Map<string, LanguageConfig>();
for (const config of LANGUAGE_CONFIGS) {
  for (const ext of config.extensions) {
    extensionMap.set(ext, config);
  }
}

export function getLanguageConfig(filePath: string): LanguageConfig | null {
  const dot = filePath.lastIndexOf(".");
  if (dot === -1) return null;
  return extensionMap.get(filePath.slice(dot).toLowerCase()) ?? null;
}

export function getSupportedExtensions(): string[] {
  return [...extensionMap.keys()];
}
