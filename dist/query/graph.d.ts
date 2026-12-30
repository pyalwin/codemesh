/**
 * `codemesh_graph` — Multi-hop relational traversal over typed MVCC edges
 * (`calls`, `extends`, `imports`, `co_changes`) with explicit confidence tags
 * (`resolved` vs `inferred`) and exact `file:Lstart-Lend` coordinates at every hop.
 */
import type { CodeMeshStore } from "../engine/mvcc.js";
import type { SyncEngine } from "../engine/sync.js";
import type { CallSite, EdgeConfidence, EdgeType, ResolvedNote, SymbolKind, TxFile, TxSymbol } from "../engine/types.js";
export interface GraphInput {
    /** File path, `file:<path>`, `symbol:<path>:<name>`, `<path>:<Symbol>`, or unique symbol name. */
    target: string;
    direction?: "out" | "in" | "both";
    depth?: number;
    edgeTypes?: EdgeType[];
    /** Include test/spec/fixture files in graph hops. Defaults to false for production targets, true for test targets. */
    includeTests?: boolean;
    /** Allow BFS traversal to expand through speculative `inferred` edges (default: false). */
    expandInferred?: boolean;
    asOfTx?: number;
    sessionId?: string;
    maxBytes?: number;
}
export interface GraphHop {
    depth: number;
    direction: "out" | "in";
    edgeType: EdgeType;
    /** Path-propagated confidence: any hop reached through an `inferred` ancestor is marked `inferred`. */
    confidence: EdgeConfidence;
    fromId: string;
    nodeId: string;
    path: string;
    name: string;
    kind: SymbolKind | "file";
    lineStart?: number;
    lineEnd?: number;
    signature?: string;
    callLine?: number;
    callsites?: CallSite[];
}
export interface GraphOutput {
    txId: number;
    status: "ok" | "not_found" | "ambiguous";
    target: string;
    /** Set when requested depth exceeded max (3) and was clamped gracefully instead of erroring. */
    clampedDepthFrom?: number;
    /** Count of same-file overload/declaration stubs skipped when auto-selecting concrete implementation. */
    overloadsSkipped?: number;
    /** Count of test-file hops omitted because includeTests was false on a production target. */
    omittedTestHops?: number;
    root?: {
        id: string;
        path: string;
        name: string;
        kind: SymbolKind | "file";
        lineStart?: number;
        lineEnd?: number;
        signature?: string;
        notes: ResolvedNote[];
    };
    ambiguousCandidates?: Array<{
        id: string;
        path: string;
        name: string;
        kind: SymbolKind;
        lineStart: number;
        lineEnd: number;
    }>;
    outgoing: GraphHop[];
    incoming: GraphHop[];
    coChanges: Array<{
        path: string;
        count: number;
        confidence: number;
    }>;
}
export declare function resolveGraphTarget(store: CodeMeshStore, rawTarget: string, txId: number, preferProd?: boolean): {
    kind: "file";
    file: TxFile;
} | {
    kind: "symbol";
    sym: TxSymbol;
    overloadsSkipped?: number;
} | {
    kind: "ambiguous";
    candidates: TxSymbol[];
} | {
    kind: "not_found";
};
export declare function queryGraph(store: CodeMeshStore, sync: SyncEngine, input: GraphInput): GraphOutput;
