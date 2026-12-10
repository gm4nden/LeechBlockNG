import {classicSyncBackup} from './migration.mjs';

// Firefox counts the UTF-8 JSON representation of each value and its key.
const HEAD='websiteSyncV1', PREFIX='websiteSyncPart';
const ITEM_BYTES=8192, TOTAL_BYTES=102400, MAX_ITEMS=512;
const encoder=new TextEncoder();
const part=(head,i)=>head.format===1 ? PREFIX+i : `${PREFIX}:${head.id}:${i}`;
const itemBytes=(key,value)=>encoder.encode(key).length+encoder.encode(JSON.stringify(value)).length;
const isChunk=key=>/^websiteSyncPart(?:\d+|:[^:]+:\d+)$/.test(key);
function validHead(head) {
  return head && (head.format===1 || head.format===2) && typeof head.id==='string' && Number.isInteger(head.parts) && head.parts>=1 && head.parts<=100;
}
async function classicVersion(text) {
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
  return 'classic:'+Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,'0')).join('');
}
function chunks(text,head) {
  const items={[HEAD]:head};
  for(let start=0;start<text.length;) {
    if(head.parts===100) throw Error('These settings exceed Firefox Sync storage. Export them to a local file instead.');
    const key=part(head,head.parts++), value={id:head.id,text:''};
    // Pack to the real byte limit rather than pessimistically wasting an item
    // for every 1000 code units. Escapes and non-ASCII text count as stored.
    let lo=start+1, hi=Math.min(text.length,start+ITEM_BYTES);
    while(lo<hi) {
      const mid=Math.ceil((lo+hi)/2);
      value.text=text.slice(start,mid);
      if(itemBytes(key,value)<=ITEM_BYTES) lo=mid;
      else hi=mid-1;
    }
    value.text=text.slice(start,lo);
    items[key]=value;
    start=lo;
  }
  return items;
}
function fits(saved,items,omit) {
  let count=0,bytes=0;
  for(const [key,value] of Object.entries(saved)) {
    if(Object.hasOwn(items,key) || omit?.has(key)) continue;
    count++;bytes+=itemBytes(key,value);
  }
  for(const [key,value] of Object.entries(items)) {
    if(omit?.has(key)) continue;
    const size=itemBytes(key,value);
    if(size>ITEM_BYTES) return false;
    count++;bytes+=size;
  }
  return count<=MAX_ITEMS && bytes<=TOTAL_BYTES;
}
export function createSyncTransfer(area) {
  const reviewed=new Map();
  let tail=Promise.resolve();
  async function publish(actor,text,authorize,prune=true) {
    const saved=await area.get(null), previous=saved[HEAD], classic=classicSyncBackup(saved);
    const classicId=classic && await classicVersion(classic.text), review=reviewed.get(actor);
    if(previous!=null && (!validHead(previous) || review?.website!==previous.id) ||
       classic && review?.classic!==classicId) throw Error('Firefox Sync has another version. Review both website and Classic settings, if present, before uploading.');
    if(!text.length) throw Error('These settings are empty. Export them to a local file instead.');
    const head={format:2,id:crypto.randomUUID(),parts:0}, items=chunks(text,head);
    // Flat keys may be the *live* settings and counters on a Classic device.
    // Never replace or erase them. Both generations can coexist in Sync.
    const retired=Object.keys(saved).filter(isChunk);
    // Atomically erase the old website payload when publishing so it doesn't
    // temporarily require bytes for both documents. Null still takes an item.
    for(const key of retired) items[key]=null;
    if(!fits(saved,items)) {
      // A failed prior cleanup or a merged losing branch can occupy item
      // slots. Free only chunks not referenced by the reviewed current head;
      // publication failure must leave that head and all Classic data usable.
      const active=new Set(previous ? Array.from({length:previous.parts},(_,i)=>part(previous,i)) : []);
      const orphans=new Set(retired.filter(key=>!active.has(key)));
      if(prune && orphans.size && fits(saved,items,orphans)) {
        authorize();
        await area.remove([...orphans]);
        return publish(actor,text,authorize,false); // Recheck both versions after changing storage.
      }
      throw Error('Not enough Firefox Sync storage to upload without losing existing settings. Export them to a local file instead.');
    }
    authorize();
    await area.set(items);
    reviewed.set(actor,{website:head.id,classic:classicId});
    // New writers never reuse retired keys. Even a late cleanup cannot
    // remove a later upload, and failed publication leaves the old file intact.
    if(retired.length) {
      try {await area.remove(retired);}
      catch {throw Error('Settings were uploaded, but Firefox could not remove empty Sync items. Retry the export to finish cleanup.');}
    }
    return true;
  }
  return {
    async read(actor,inspect,source){
      const items=await area.get(null), head=items[HEAD];
      let id,text;
      if(source==='classic' || source===undefined && head==null) {
        const classic=classicSyncBackup(items);
        if(!classic) throw Error(source==='classic' ? 'No Classic settings have been exported to Firefox Sync.' : 'No website settings have been exported to Firefox Sync.');
        source='classic';text=classic.text;id=await classicVersion(text);
      } else {
        source='website';
        if(!validHead(head)) throw Error('Cannot read this synchronized format. Local settings are unchanged.');
        text='';
        for(let i=0;i<head.parts;i++){const piece=items[part(head,i)];if(piece?.id!==head.id || typeof piece.text!=='string') throw Error('The synchronized settings are incomplete. Retry when Firefox Sync finishes.');text+=piece.text;}
        id=head.id;
      }
      // An unreadable document (e.g. a redacted password on a fresh profile)
      // is not an inspected version and must not authorize its replacement.
      const result=inspect(text,source);
      reviewed.set(actor,{...reviewed.get(actor),[source]:id});
      return result;
    },
    write(actor,text,authorize){
      const next=tail.then(()=>publish(actor,text,authorize));
      tail=next.catch(()=>{});
      return next;
    },forget(actor){reviewed.delete(actor);},
  };
}
