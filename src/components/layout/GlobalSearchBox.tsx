import {useEffect,useId,useMemo,useRef,useState} from 'react';
import {useLocation,useNavigate} from 'react-router-dom';
import {ArrowUpRight,Search,X} from 'lucide-react';
import {useTenantSettings} from '../../settings/TenantSettingsProvider';
import {useSession} from '../../integration/SessionProvider.tsx';
import {fetchGlobalSearch,hasAnyGlobalSearchAccess,mapGlobalSearchToOptions} from '../../integration/ops.ts';
import {globalSearchRecords} from '../../utils/globalSearchRecords';
import {searchResults} from '../../utils/globalSearch';
import {useUiCopy} from '../../i18n/useUiCopy';

type DisplaySearchResult={id:string;kind:string;label:string;helper:string;path:string};

/** Instant, keyboard-accessible global ERP search. Never submits to a separate results page. */
export function GlobalSearchBox(){
 const {text,language}=useUiCopy();
 const {state,actorId,personal}=useTenantSettings();
 const {mode,snapshot}=useSession();
 const connected=mode==='connected';
 const accessToken=connected&&snapshot.status==='authenticated'?snapshot.accessToken:'';
 const canLiveSearch=connected&&snapshot.status==='authenticated'&&hasAnyGlobalSearchAccess(snapshot.permissions);
 const principalKey=connected&&snapshot.status==='authenticated'?`${snapshot.tenantId}:${snapshot.userId}:${snapshot.epoch}`:'preview';
 const navigate=useNavigate();
 const location=useLocation();
 const [query,setQuery]=useState('');
 const [open,setOpen]=useState(false);
 const [active,setActive]=useState(0);
 const [liveState,setLiveState]=useState<{principalKey:string;query:string;items:DisplaySearchResult[]}>({principalKey,query:'',items:[]});
 const [liveLoading,setLiveLoading]=useState(false);
 const [liveError,setLiveError]=useState<string|null>(null);
 const field=useRef<HTMLInputElement>(null);
 const root=useRef<HTMLDivElement>(null);
 const listId=useId();

 useEffect(()=>{
  setQuery('');setOpen(false);setActive(0);
  setLiveState({principalKey,query:'',items:[]});
  setLiveLoading(false);setLiveError(null);
 },[principalKey]);

 const textRef=useRef(text);
 textRef.current=text;

 useEffect(()=>{
  if(!connected)return;
  const trimmed=query.trim();
  if(!trimmed||!accessToken||!canLiveSearch){
   setLiveState({principalKey,query:trimmed,items:[]});
   setLiveLoading(false);setLiveError(null);
   return;
  }
  const controller=new AbortController();
  setLiveLoading(true);
  setLiveError(null);
  const timer=window.setTimeout(async()=>{
   try{
    const data=await fetchGlobalSearch(accessToken,trimmed,{limit:6,signal:controller.signal});
    if(controller.signal.aborted)return;
    const mapped:DisplaySearchResult[]=mapGlobalSearchToOptions(data).slice(0,8).map(opt=>({
     id:opt.id,
     kind:language==='Bangla'?opt.kindBn:opt.kind,
     label:opt.label,
     helper:opt.helper,
     path:opt.path,
    }));
    setLiveState({principalKey,query:trimmed,items:mapped});
    setLiveLoading(false);
   }catch{
    if(controller.signal.aborted)return;
    setLiveState({principalKey,query:trimmed,items:[]});
    setLiveLoading(false);
    setLiveError(textRef.current('Live search failed. Please retry.','লাইভ খোঁজা ব্যর্থ হয়েছে।'));
   }
  },180);
  return()=>{window.clearTimeout(timer);controller.abort();};
 },[connected,canLiveSearch,principalKey,query,accessToken,language]);

 const records=useMemo(()=>connected?[]:globalSearchRecords(state,actorId,personal.language),[connected,state,actorId,personal.language]);
 const previewResults=useMemo(()=>!connected&&query.trim()?searchResults(records,query,personal.searchMode??'Default').slice(0,8):[],[connected,query,records,personal.searchMode]);
 const trimmedQuery=query.trim();
 const scopedLiveResults=liveState.principalKey===principalKey&&liveState.query===trimmedQuery?liveState.items:[];
 const results:DisplaySearchResult[]=connected?scopedLiveResults:previewResults;
 const visible=open&&Boolean(trimmedQuery);
 const selected=Math.min(active,Math.max(0,results.length-1));
 const openResult=(item:DisplaySearchResult)=>{
  setOpen(false);setQuery('');setActive(0);
  navigate(item.path);
 };
 useEffect(()=>{
  setOpen(false);setQuery('');setActive(0);
 },[location.pathname,location.search]);
 useEffect(()=>{
  const shortcut=(event:KeyboardEvent)=>{
   if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='k'){
    if(Array.from(document.querySelectorAll('[role="dialog"][aria-modal="true"],[data-slot="dialog-content"]'))
      .some(dialog=>dialog.getClientRects().length))return;
    event.preventDefault();
    field.current?.focus();field.current?.select();
    if(field.current?.value.trim())setOpen(true);
   }
  };
  window.addEventListener('keydown',shortcut);
  return()=>window.removeEventListener('keydown',shortcut);
 },[]);
 useEffect(()=>{
  if(!open)return;
  const outside=(event:PointerEvent)=>{
   if(!root.current?.contains(event.target as Node))setOpen(false);
  };
  document.addEventListener('pointerdown',outside);
  return()=>document.removeEventListener('pointerdown',outside);
 },[open]);
 const clear=()=>{setQuery('');setOpen(false);setActive(0);setLiveState({principalKey,query:'',items:[]});setLiveError(null);field.current?.focus();};
 return <div ref={root} role="search" className="relative order-none min-w-[48px] flex-1 max-[374px]:order-last max-[374px]:w-full max-[374px]:basis-full sm:max-w-md">
  <Search className="pointer-events-none absolute left-3 top-[10px] z-10 size-4 text-ink-400" aria-hidden="true"/>
  <input ref={field} type="search" aria-label={text("Global search","সবখানে খুঁজুন")} role="combobox"
   aria-autocomplete="list" aria-haspopup="listbox" aria-expanded={visible}
   aria-controls={visible?listId:undefined}
   aria-activedescendant={visible&&!liveLoading&&results.length?listId+'-option-'+selected:undefined}
   autoComplete="off" maxLength={connected?80:undefined} value={query}
   onChange={event=>{setQuery(event.target.value);setOpen(!!event.target.value.trim());setActive(0);}}
   onFocus={()=>{if(query.trim())setOpen(true);}}
   onKeyDown={event=>{
    if(event.key==='Escape'){if(visible){event.preventDefault();setOpen(false);}else if(query){clear();}return;}
    if(event.key==='ArrowDown'||event.key==='ArrowUp'){
     event.preventDefault();setOpen(true);setActive(index=>results.length?(index+(event.key==='ArrowDown'?1:-1)+results.length)%results.length:0);
     return;
    }
    if(event.key==='Enter'){
     event.preventDefault();
     if(connected&&liveLoading)return;
     const first=results[selected]??results[0];
     if(first)openResult(first);
    }
    if(event.key==='Tab')setOpen(false);
   }}
   placeholder={text("Search products, parties, invoices…","পণ্য, ক্রেতা, বিল খুঁজুন…")} className="h-9 w-full min-w-0 appearance-none rounded-lg border border-border bg-ink-50 pl-9 pr-11 text-sm text-ink placeholder:text-ink-400 focus:border-teal-500 focus:bg-card focus:outline-none focus:ring-2 focus:ring-teal-500/20 [&::-webkit-search-cancel-button]:hidden"/>
  {query?<button type="button" aria-label={text("Clear global search","খোঁজা মুছুন")} title={text("Clear global search","খোঁজা মুছুন")}
    onMouseDown={event=>event.preventDefault()} onClick={clear}
    className="absolute right-1.5 top-[4px] flex size-7 items-center justify-center rounded-md text-ink-400 hover:bg-ink-100 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500/30">
    <X className="size-4" aria-hidden="true"/>
   </button>:<kbd className="pointer-events-none absolute right-2 top-[8px] hidden rounded border border-ink-200 bg-card px-1.5 py-0.5 text-[10px] text-ink-500 sm:block">Ctrl K</kbd>}
  {visible&&<div className="fixed inset-x-3 top-14 z-[100] mt-0 max-[374px]:top-[104px] overflow-hidden rounded-xl border border-border bg-popover text-ink shadow-xl sm:absolute sm:inset-x-0 sm:top-full sm:z-[80] sm:mt-2">
   <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2 text-[11px] text-ink-500">
    <span>{connected?text('Live search','লাইভ খোঁজা'):personal.searchMode==='Advanced'?text('Advanced fuzzy search','উন্নত খোঁজা'):text('Instant search','সরাসরি খোঁজা')} · {liveLoading?text('Searching…','খোঁজা হচ্ছে…'):`${results.length} ${text(results.length===1?'match':'matches','টি ফল')}`}{!liveLoading&&results.length===8?text(' shown',' দেখাচ্ছে'):''}</span>
    <span className="hidden sm:inline">{text('↑↓ Navigate · Enter Open · Esc Close','↑↓ বাছুন · Enter খুলুন · Esc বন্ধ')}</span>
   </div>
   <div id={listId} role="listbox" aria-label={text("Global search suggestions","খোঁজার ফলাফল")} className="max-h-[min(60vh,360px)] overflow-auto p-1 scrollbar-thin">
    {liveLoading?<p role="status" className="px-3 py-5 text-sm text-ink-500">{text('Searching live records…','লাইভ তথ্য খোঁজা হচ্ছে…')}</p>:liveError?<p role="alert" className="px-3 py-5 text-sm text-danger">{liveError}</p>:results.length?results.map((item,index)=><button key={item.kind+':'+item.id+':'+item.path}
      id={listId+'-option-'+index} type="button" role="option" aria-selected={selected===index}
      onMouseDown={event=>event.preventDefault()}
      onMouseEnter={()=>setActive(index)} onClick={()=>openResult(item)}
      style={{backgroundColor:selected===index?'var(--card)':'var(--popover)',color:'var(--ink)',boxShadow:selected===index?'inset 0 0 0 2px var(--primary)':undefined}}
      className={'flex min-h-12 w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-teal-500/30 '+(selected===index?'bg-accent text-ink ring-1 ring-inset ring-primary/25':'text-ink hover:bg-ink-50')}>
      <span className="min-w-0 flex-1"><span className="block truncate font-medium">{item.label}</span>
       <span className={'block truncate text-xs '+(selected===index?'text-ink':'text-ink-500')} style={{color:selected===index?'var(--ink)':'var(--ink-500)'}}>{item.helper}</span></span>
      <span className="shrink-0 text-[10px] text-ink-500">{item.kind}</span>
      <ArrowUpRight className="size-3.5 shrink-0 text-ink-400" aria-hidden="true"/>
     </button>):<p role="status" className="px-3 py-5 text-sm text-ink-500">{text("No matching records. Try fewer words.","কোনো ফল পাওয়া যায়নি। অন্যভাবে খুঁজুন।")}</p>}
   </div>
   <div className="border-t border-border px-3 py-2 text-[11px] text-ink-500">{connected?text('Live search · Only records and modules you can access','লাইভ খোঁজা · শুধু আপনার অনুমতির তথ্য দেখাবে'):text('Preview search · Only records and modules you can access','নমুনা খোঁজা · শুধু আপনার অনুমতির তথ্য দেখাবে')}</div>
  </div>}
 </div>;
}
