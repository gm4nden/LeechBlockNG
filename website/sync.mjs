import {classicSyncBackup} from './migration.mjs';

// Firefox counts the UTF-8 JSON representation of each value and its key.
const HEAD='websiteSyncV1', PREFIX='websiteSyncPart';
const ITEM_BYTES=8192, TOTAL_BYTES=102400, MAX_ITEMS=512;
const encoder=new TextEncoder();
const freshPart=(id,i)=>`${PREFIX}:${id}:${i}`;
const itemBytes=(key,value)=>encoder.encode(key).length+encoder.encode(JSON.stringify(value)).length;
const isChunk=key=>/^websiteSyncPart(?:\d+|:[^:]+:\d+)$/.test(key);
function validHead(head) {
  if(!head || typeof head.id!=='string' || !Number.isInteger(head.parts) || head.parts<1 || head.parts>100) return false;
  return head.format===1 || head.format===2 || head.format===4 || head.format===3 && Array.isArray(head.slots) &&
    head.slots.length===head.parts && head.slots.every(key=>typeof key==='string' && isChunk(key)) && new Set(head.slots).size===head.parts;
}
const incomplete=()=>{throw Error('The synchronized settings are incomplete. Retry when Firefox Sync finishes.');};
const slotIndex=key=>Number(key.match(/\d+$/)[0]);
function chunkKeys(head,items) {
  if(head.format===3) return head.slots;
  if(head.format!==4) return Array.from({length:head.parts},(_,i)=>head.format===1 ? PREFIX+i : freshPart(head.id,i));
  // A reused slot already names its index. The value's generation binds it
  // to this manifest, even if Firefox delivers the keys out of order.
  const keys=new Array(head.parts);
  let count=0;
  for(const key of Object.keys(items)) if(items[key]?.id===head.id && isChunk(key)) {
    const i=slotIndex(key);
    if(i>=head.parts || keys[i]!==undefined) incomplete();
    keys[i]=key;
    count++;
  }
  if(count!==head.parts) incomplete();
  return keys;
}
async function classicVersion(text) {
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
  return 'classic:'+Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,'0')).join('');
}
function chunks(text,id,slots) {
  const head={format:slots?4:2,id,parts:0};
  const items={[HEAD]:head};
  for(let start=0;start<text.length;) {
    if(head.parts===100) throw Error('These settings exceed Firefox Sync storage. Export them to a local file instead.');
    const i=head.parts++, slot=slots?.[i];
    const key=slot && slotIndex(slot)===i ? slot : freshPart(id,i);
    const value={id,text:''};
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
    const id=crypto.randomUUID(), oldKeys=Object.keys(saved).filter(isChunk);
    const activeKeys=previous && chunkKeys(previous,saved);
    let items, retired;
    // Prefer independent generation keys. At the item ceiling, overwrite the
    // reviewed head's active slots in the same atomic set as the new manifest.
    // Never reuse an orphan: a delayed cleanup may still own that key.
    for(const reuse of previous ? [null,activeKeys] : [null]) {
      items=chunks(text,id,reuse);
      retired=oldKeys.filter(key=>!Object.hasOwn(items,key));
      for(const key of retired) items[key]=null;
      if(fits(saved,items)) break;
      if(prune) {
        const active=new Set(activeKeys);
        const orphans=new Set(retired.filter(key=>!active.has(key)));
        if(orphans.size && fits(saved,items,orphans)) {
          authorize();
          await area.remove([...orphans]);
          return publish(actor,text,authorize,false);
        }
      }
      if(reuse || !previous) throw Error('Not enough Firefox Sync storage to upload without losing existing settings. Export them to a local file instead.');
    }
    authorize();
    await area.set(items);
    reviewed.set(actor,{website:id,classic:classicId});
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
        for(const key of chunkKeys(head,items)){const piece=items[key];if(piece?.id!==head.id || typeof piece.text!=='string') incomplete();text+=piece.text;}
        id=head.id;
      }
      // Parsing a backup is not the same as showing its comparison. Only the
      // editor that actually presented this exact candidate may authorize it.
      return inspect(text,source,()=>reviewed.set(actor,{...reviewed.get(actor),[source]:id}));
    },
    write(actor,text,authorize){
      const next=tail.then(()=>publish(actor,text,authorize));
      tail=next.catch(()=>{});
      return next;
    },forget(actor){reviewed.delete(actor);},
  };
}
