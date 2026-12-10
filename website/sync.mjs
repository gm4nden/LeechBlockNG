import {classicSyncBackup} from './migration.mjs';

// Firefox limits each item to 8 KiB; even 1000 escaped UTF-16 units fit.
const HEAD='websiteSyncV1', PREFIX='websiteSyncPart';
const part=(head,i)=>head.format===1 ? PREFIX+i : `${PREFIX}:${head.id}:${i}`;
function validHead(head) {
  return (head.format===1 || head.format===2) && typeof head.id==='string' && Number.isInteger(head.parts) && head.parts>=1 && head.parts<=100;
}
async function classicVersion(text) {
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
  return 'classic:'+Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,'0')).join('');
}
export function createSyncTransfer(area) {
  const reviewed=new Map();
  let tail=Promise.resolve();
  async function publish(actor,text,authorize) {
    const saved=await area.get(null), previous=saved[HEAD], classic=classicSyncBackup(saved);
    if(previous ? !validHead(previous) || reviewed.get(actor)!==previous.id
      : classic && reviewed.get(actor)!==await classicVersion(classic.text)) throw Error('Firefox Sync has another version. Review it before replacing it.');
    const count=Math.ceil(text.length/1000);
    if(!count || count>100) throw Error('These settings exceed Firefox Sync storage or are empty. Export them to a local file instead.');
    const head={format:2,id:crypto.randomUUID(),parts:count}, items={[HEAD]:head};
    // Every new publication has fresh keys. Retire all chunks in this
    // snapshot, including losing generations merged from other profiles.
    // Keys created after this read are not in the removal list.
    const retired=Object.keys(saved).filter(key=>/^websiteSyncPart(?:\d+|:[^:]+:\d+)$/.test(key));
    if(classic) retired.push(...classic.keys);
    // Erase the old payload in the same set as the new head, so replacing a
    // near-quota file doesn't temporarily require space for both documents.
    for(const key of retired) items[key]=null;
    for(let i=0;i<count;i++) items[part(head,i)]={id:head.id,text:text.slice(i*1000,(i+1)*1000)};
    authorize();
    await area.set(items);
    reviewed.set(actor,head.id);
    // New writers never reuse retired keys. Even a late cleanup cannot
    // remove a later upload, and failed publication leaves the old file intact.
    if(retired.length) {
      try {await area.remove(retired);}
      catch {throw Error('Settings were uploaded, but Firefox could not remove empty Sync items. Retry the export to finish cleanup.');}
    }
    return true;
  }
  return {
    async read(actor){
      const items=await area.get(null), head=items[HEAD];
      if(!head) {
        const classic=classicSyncBackup(items);
        if(!classic) throw Error('No website settings have been exported to Firefox Sync.');
        reviewed.set(actor,await classicVersion(classic.text));
        return classic.text;
      }
      if(!validHead(head)) throw Error('Cannot read this synchronized format. Local settings are unchanged.');
      let text='';
      for(let i=0;i<head.parts;i++){const piece=items[part(head,i)];if(piece?.id!==head.id || typeof piece.text!=='string') throw Error('The synchronized settings are incomplete. Retry when Firefox Sync finishes.');text+=piece.text;}
      reviewed.set(actor,head.id);return text;
    },
    write(actor,text,authorize){
      const next=tail.then(()=>publish(actor,text,authorize));
      tail=next.catch(()=>{});
      return next;
    },forget(actor){reviewed.delete(actor);},
  };
}
