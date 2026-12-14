import type { CodeReviewRun,CodeReviewFinding } from "@mermaide/protocol";
type Finding=Pick<CodeReviewFinding,"id"|"status"|"path"|"side"|"line"|"severity"|"message"|"suggestion"|"reviewers">;
/** VS Code ranges are zero-based. The adapter supplies only captured virtual documents. */
export function commentPlan(run:{state:CodeReviewRun["state"];findings:readonly Finding[]},source:(path:string,side:"before"|"after")=>string|undefined) {
 if(run.state!=="completed")return [];
 return run.findings.flatMap(f=>{const content=source(f.path,f.side);if(f.status!=="confirmed"||content===undefined||f.line<1||f.line>content.split("\n").length)return [];
 return [{id:f.id,path:f.path,side:f.side,line:f.line-1,body:`${f.severity}: ${f.message}${f.suggestion?"\n\n"+f.suggestion:""}`,author:f.reviewers.join(", ")}];});
}
