// Synthetic option shapes only. No exported profile or browsing records.
export const NOW = new Date(2025, 11, 9, 13, 10, 0).getTime();
const YOUTUBE = 'youtube.com *.youtube.com youtu.be';
const REDDIT = 'reddit.com *.reddit.com';
const DISCORD = 'discord.com discord.gg';
const LINKEDIN = 'linkedin.com *.linkedin.com';
export const timerId = set => `a0000000-0000-4000-8000-${String(set).padStart(12,'0')}`;
const allDays = () => Array(7).fill(true);

export function legacyFixture({ids=true}={}) {
  const options = {numSets:'12',apt:''};
  const set = (n, values) => {
    if (ids) options[`timerId${n}`] = timerId(n);
    for (const [key,value] of Object.entries({days:allDays(),activeBlock:true,...values})) options[`${key}${n}`] = value;
  };
  const delay = (seconds, auto = true) => ({times:'0000-2400',blockURL:'delayed.html?$S&$U',delaySecs:String(seconds),delayAutoLoad:auto});
  const limit = (minutes, period, audio = false) => ({limitMins:String(minutes),limitPeriod:String(period * 60),countFocus:!audio,countAudio:audio});
  set(1,{setName:'YouTube entry',sites:YOUTUBE,...delay(60),delayCancel:false});
  set(2,{setName:'YouTube short',sites:YOUTUBE,...limit(40,120,true),timerVisible:true,timerSize:'2',timerAnchor:'8',timerOffsetX:'-17.5',timerOffsetY:'-23',timerLabel:false,showTimer:false});
  set(3,{setName:'YouTube daily',sites:YOUTUBE,...limit(180,1440,true)});
  set(4,{setName:'Reddit entry',sites:REDDIT,...delay(45,false),delayCancel:true});
  set(5,{setName:'Reddit short',sites:REDDIT,...limit(15,30)});
  set(6,{setName:'Discord until 14',sites:DISCORD,times:'0000-1400'});
  set(7,{setName:'Discord entry',sites:DISCORD,...delay(45),disable:true});
  set(8,{setName:'Discord hourly',sites:DISCORD,...limit(30,60),disable:true});
  set(9,{setName:'Discord daily',sites:DISCORD,...limit(80,1440),disable:true});
  set(10,{setName:'LinkedIn all day',sites:LINKEDIN,times:'0000-2400'});
  set(11,{setName:'Shared morning',sites:`${YOUTUBE} ${REDDIT}`,times:'0000-1200',disable:true});
  set(12,{setName:'Options',sites:'',times:'0000-1000,1020-1200,1220-2400'});
  return options;
}

export function profileFixture() {
  const options = legacyFixture();
  const nowSeconds = NOW / 1000;
  const periodStart = globalThis.LeechBlockLegacy.getTimePeriodStart;
  options.timedata2 = [nowSeconds-86400,6712.25,periodStart(nowSeconds,'7200',''),2103.5,0,0,0,0,0];
  options.timedata3 = [nowSeconds-86400,10003.5,periodStart(nowSeconds,'86400',''),9600,0,0,0,0,0];
  // Inactive rules preserve counters too, even though changing an export alone
  // can never invent them.
  options.timedata9 = [nowSeconds-86400,100,periodStart(nowSeconds,'86400',''),100,0,0,0,0,0];
  return options;
}

// Classic escapes newlines in text controls except sites/times. Text exports
// also encode day selections as a bit mask and use CRLF on Windows.
export function asLegacyExport(options) {
  return Object.fromEntries(Object.entries(options).filter(([key]) => !key.startsWith('timedata')).map(([key,value]) =>
    [key,typeof value === 'string' && !/^(sites|times)\d+$/.test(key) ? value.replace(/\n/g, '\\n') : value]));
}
export function asLegacyText(options) {
  return Object.entries(asLegacyExport(options)).map(([key,value]) => `${key}=${Array.isArray(value) ? value.reduce((n,on,i) => n + (on ? 2**i : 0),0) : value}`).join('\r\n');
}
