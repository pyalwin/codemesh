/**
 * Language registry mapping file extensions to Tree-sitter grammars.
 * Fixes the v1 bug where `.tsx` shared `name: "typescript"` and never loaded `mod.tsx`.
 */
export interface LanguageConfig {
    name: string;
    extensions: string[];
    grammarPackage: string;
}
export declare function getLanguageConfig(filePath: string): LanguageConfig | null;
export declare function getSupportedExtensions(): string[];
