import {open,rename} from 'node:fs/promises';
export const stateDir=process.env.LEADWATCH_STATE??'/var/lib/leadwatch';
export const lastSeenFile=dir=>dir+'/last-seen';
// Synced before the rename, so a power cut leaves the old file or the new one and never an empty one.
export async function save(path,text){
 const tmp=path+'.'+process.pid+'.tmp',file=await open(tmp,'w',0o600);
 try{await file.writeFile(text);await file.sync();}finally{await file.close();}
 await rename(tmp,path);
}
