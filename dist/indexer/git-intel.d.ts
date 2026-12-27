/**
 * Git intelligence extractor — churn hotspots & pairwise co-change coupling.
 * Uses `execFileSync` with argv (no shell interpolation). Non-fatal if not a git repo.
 */
export interface GitIntelResult {
    gitHead: string | null;
    churn: Map<string, {
        changeCount: number;
        lastChanged: string;
    }>;
    coChanges: Array<{
        fromPath: string;
        toPath: string;
        count: number;
        confidence: number;
    }>;
}
export declare function getGitHead(projectRoot: string): string | null;
export declare function analyzeGitHistory(projectRoot: string, maxCommits?: number): GitIntelResult;
