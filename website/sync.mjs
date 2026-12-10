// Firefox limits each sync item to 8 KiB. Split on UTF-16 units; 1000 units
// fit even if every character has to be JSON-escaped. Publish all pieces and
// their generation together. A remote update is a proposed import, not a save.
const HEAD='websiteSyncV1', part=i=>'websiteSyncPart'+i;
export function createSyncTransfer(area) {
  const reviewed=new Map();
  return {
    async read(actor){
      const items=await area.get(null), head=items[HEAD];
      if(!head) throw Error('No website settings have been exported to Firefox Sync.');
      if(head.format!==1 || !Number.isInteger(head.parts) || head.parts<1 || head.parts>100) throw Error('Cannot read this synchronized format. Local settings are unchanged.');
      let text='';
      for(let i=0;i<head.parts;i++){const piece=items[part(i)];if(piece?.id!==head.id || typeof piece.text!=='string') throw Error('The synchronized settings are incomplete. Retry when Firefox Sync finishes.');text+=piece.text;}
      reviewed.set(actor,head.id);return text;
    },
    async write(actor,text,authorize){
      const current=(await area.get(HEAD))[HEAD]?.id;
      if(current && reviewed.get(actor)!==current) throw Error('Firefox Sync has another version. Review it before replacing it.');
      const id=crypto.randomUUID(), count=Math.ceil(text.length/1000);
      if(count>100) throw Error('These settings exceed Firefox Sync storage. Export them to a local file instead.');
      const items={[HEAD]:{format:1,id,parts:count}};
      for(let i=0;i<count;i++) items[part(i)]={id,text:text.slice(i*1000,(i+1)*1000)};
      authorize(); await area.set(items);reviewed.set(actor,id);return true;
    },forget(actor){reviewed.delete(actor);},
  };
}
