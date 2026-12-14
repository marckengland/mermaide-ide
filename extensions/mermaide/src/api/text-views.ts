import * as vscode from 'vscode';
/** Read-only virtual documents avoid unsaved-editor prompts for extension output. */
export function textViews(context:vscode.ExtensionContext):(title:string,text:string)=>Promise<void> {
  let installed=false,sequence=0;
  const contents=new Map<string,string>();
  return async(title,text)=>{
    if(!installed){
      installed=true;
      context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider('mermaide-extension',{provideTextDocumentContent:uri=>contents.get(uri.toString())??''}),vscode.workspace.onDidCloseTextDocument(document=>{if(document.uri.scheme==='mermaide-extension')contents.delete(document.uri.toString());}),{dispose(){contents.clear();}});
    }
    const uri=vscode.Uri.from({scheme:'mermaide-extension',path:`/${++sequence}/${title.slice(0,200).replaceAll('/','-')}.txt`});
    contents.set(uri.toString(),text);while(contents.size>20)contents.delete(contents.keys().next().value!);
    const document=await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(document,{preview:true});
  };
}
