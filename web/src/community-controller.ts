import { CommunityClient, CommunityClientError, type StationProfile, type StationBoard, type BoardEntry } from './community-client.js';
import { formatElapsed } from './play-status.js';
import { AccountClientError } from './account-client.js';
import { renderPlayerAvatar } from './themed-player-avatar.js';
import { renderFinishComparison } from './finish-comparison.js';
import type { StationResult } from './community-client.js';
import { ownResultPresentation, type OwnResultPresentation } from './own-result-presentation.js';
export interface CommunityContext { puzzleId:string; number:number; completed:boolean; failed:boolean; rankingEligible:boolean }
export interface CommunityOptions {
  client?:CommunityClient; isActive?:()=>boolean;
  beforeLoad?:()=>Promise<Pick<CommunityContext,'completed'|'failed'|'rankingEligible'>|void>;
  onProfileChanged?:(profile:StationProfile)=>void;
  accountsAvailable?:()=>boolean;
  onAccountAction?:(mode:'login'|'signup')=>Promise<void>;
  onProfileAction?:()=>Promise<void>;
}
export function weeklySignals(serverDate: string, activity: readonly boolean[]) {
  const today = Date.parse(`${serverDate}T00:00:00Z`);
  const short = new Intl.DateTimeFormat('en-GB', { weekday: 'short', timeZone: 'UTC' });
  const full = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
  return Array.from({ length: 7 }, (_, index) => {
    const day = new Date(today - (6 - index) * 86_400_000);
    return { date: day.toISOString().slice(0, 10), label: short.format(day).slice(0, 2),
      description: `${full.format(day)}: ${activity[index] ? 'transmission finished' : 'no daily finish'}`,
      active: activity[index] === true, today: index === 6 };
  });
}


export class CommunityController {
  private readonly client:CommunityClient;
  private context:CommunityContext|null=null;
  private generation=0;
  private abort:AbortController|null=null;
  private tableContext: { puzzleId: string; featured: boolean } | null = null;
  constructor(private readonly surface:HTMLElement, private readonly options:CommunityOptions={}) {
    this.client=options.client??new CommunityClient();
    this.node('community-retry').addEventListener('click',()=>{void this.refresh();});
  }
  private node<T extends HTMLElement=HTMLElement>(id:string):T {
    const node=this.surface.querySelector<T>('#'+id);if(!node)throw new Error('Missing board element '+id);return node;
  }
  get canLeave():boolean{return true;}
  private active():boolean{return this.options.isActive?.()??!this.surface.hidden;}
  async open(context:CommunityContext,isCurrent=()=>this.active()):Promise<void>{this.cancel();this.context=context;await this.refresh(isCurrent);}
  cancel():void{this.generation++;this.abort?.abort();this.abort=null;}
  beginPuzzle():void{
    // A dated deep link can mount this panel before its puzzle has loaded.
    this.cancel();this.context=null;this.tableContext=null;
    this.node('community-transmission').textContent='';
    this.showLoading();
  }
  private showLoading():void{
    this.surface.setAttribute('aria-busy','true');this.node('community-retry').hidden=true;
    const comparison=this.node('community-comparison');
    comparison.hidden=true;comparison.replaceChildren();
    this.node('community-participation-note').textContent='';
    this.node('community-load-status').textContent='Loading the leaderboard…';
    for(const id of ['community-table-wrap','community-empty','community-your-result'])this.node(id).hidden=true;
  }
  async refresh(isCurrent=()=>this.active()):Promise<void>{
    if(!this.context||!isCurrent())return;
    const context=this.context,generation=++this.generation;this.abort?.abort();const abort=new AbortController();this.abort=abort;
    const current=()=>generation===this.generation&&isCurrent();
    this.showLoading();
    this.node('community-transmission').textContent='Transmission '+String(context.number).padStart(3,'0');
    try{
      const latest=await this.options.beforeLoad?.();if(!current())return;if(latest)this.context={...context,...latest};
      const {board,player:profile,result}=await this.client.getView(context.puzzleId,abort.signal);
      if(!current())return;
      if(!board)throw new CommunityClientError('INVALID_RESPONSE','The station returned an unreadable update. Please try again.');
      const saved=result.status==='fulfilled'&&result.value.puzzleId===context.puzzleId?result.value:null;
      if(board.status==='rejected'&&saved?.result.status!=='solved')throw board.reason;
      const player=profile.status==='fulfilled'?profile.value:null;
      if(player)this.options.onProfileChanged?.(player);
      this.render(board.status==='fulfilled'?board.value:null,player,saved);
      const comparisonFailed=this.context?.completed&&saved?.result.status!=='solved';
      if(comparisonFailed)this.node('community-empty').hidden=true;
      this.node('community-load-status').textContent=board.status==='rejected'?'Leaderboard unavailable. Your saved result is shown.':comparisonFailed?'Your result could not be loaded. Please try again.':profile.status==='rejected'?'Profile unavailable.':'';
      this.node('community-retry').hidden=board.status==='fulfilled'&&profile.status==='fulfilled'&&!comparisonFailed;
    }catch(error){if(!current())return;this.node('community-load-status').textContent=error instanceof CommunityClientError||error instanceof AccountClientError?error.message:'The leaderboard could not be loaded. Please try again.';this.node('community-retry').hidden=false;}
    finally{if(current()){this.surface.setAttribute('aria-busy','false');this.abort=null;}}
  }
  private render(board:StationBoard|null,profile:StationProfile|null,result:StationResult|null):void{
    const entries=board?.entries??[];
    const kind=renderFinishComparison(this.node('community-comparison'),{
      surface:'leaderboard',board,result,displayName:profile?.displayName,
    });
    const publicOwn=board?.yourEntry??entries.find(entry=>entry.isYou)??null;
    const own=ownResultPresentation({puzzleId:this.context!.puzzleId,result,profile,publicOwn,
      publicOwnVisible:entries.some(entry=>entry.isYou)});
    this.node('community-ranking-rule').textContent=(board?.ranking??result?.ranking)==='fastest'
      ?'Fastest time, then fewest mistakes. Letter hints marked.':'Fewest mistakes, then time. Letter hints marked.';
    const count=board?.totalEntries??0;
    this.node('community-total').textContent=`${count} ranked ${count===1?'result':'results'}`;
    this.node('community-rows').replaceChildren(...entries.map(entry=>this.row(entry)));
    const table=this.node<HTMLDetailsElement>('community-table-wrap');
    table.hidden=entries.length===0;
    // A time strip alone cannot explain rank across different mistake counts.
    const allRowsFeatured=(kind==='solo'||kind==='strip')&&count===entries.length&&
      entries.every(entry=>entry.mistakes===entries[0]?.mistakes);
    if (count && (this.tableContext?.puzzleId !== this.context!.puzzleId || this.tableContext.featured !== allRowsFeatured)) {
      table.open=!allRowsFeatured;
    }
    this.tableContext = count ? { puzzleId: this.context!.puzzleId, featured: allRowsFeatured } : null;
    this.node('community-empty').hidden=board===null||entries.length>0||own!==null||kind!=='empty';
    const ownSurface=this.node('community-your-result');
    ownSurface.replaceChildren();ownSurface.hidden=!own?.showSeparateRow;
    if(own?.showSeparateRow){
      const ownFeatured=kind!=='empty'&&entries.length===0&&result?.result.status==='solved';
      this.renderOwn(ownSurface,own,profile,ownFeatured);
      ownSurface.hidden=ownSurface.childElementCount===0;
    }
    let note='';
    if(own?.showSeparateRow&&own.isPersonal){
      note=profile?.kind==='member'&&!profile.displayName
        ?'Choose a public name in Profile to add your completed puzzles.'
        :profile?.kind==='guest'
          ?'An account syncs your history and adds completed puzzles to their leaderboards.'
          :'';
    }
    this.node('community-participation-note').textContent=note;
  }
  private renderOwn(surface:HTMLElement,own:OwnResultPresentation,profile:StationProfile|null,featured:boolean):void{
    if(own.position||!featured){
      const heading=document.createElement('p');heading.className='community-own-heading';
      heading.textContent=own.position?`${own.position.label==='Comparison'?'Your comparison':'Your rank'} · ${own.position.value}`:'Your saved result';
      if(own.position)heading.title=own.position.detail;
      surface.append(heading);
    }
    if(!featured){
      const table=document.createElement('table');table.className='community-table community-own-table';
      const caption=document.createElement('caption');caption.className='sr-only';caption.textContent='Your saved result for this transmission.';
      const head=document.createElement('thead'),headers=document.createElement('tr');
      for(const label of ['#','Player','Mistakes','Time']){
        const cell=document.createElement('th');cell.setAttribute('scope','col');cell.textContent=label;if(label==='#')cell.setAttribute('aria-label','Position');headers.append(cell);
      }
      head.append(headers);const body=document.createElement('tbody');
      const position=own.publicRank??(own.position?Number.parseInt(own.position.value,10):null);
      body.append(this.performanceRow(own,{rank:position===null?'—':String(position).padStart(2,'0'),
        rankLabel:own.position?`${own.position.label} ${own.position.value}`:'Saved result',isYou:true,personal:own.isPersonal}));
      table.append(caption,head,body);surface.append(table);
    }
    if(own.isPersonal&&this.options.accountsAvailable?.()){
      const actions=document.createElement('div');actions.className='community-own-actions';
      const add=(label:string,action:()=>Promise<void>)=>{const button=document.createElement('button');button.type='button';button.className='text-button';button.textContent=label;
        const generation=this.generation;button.addEventListener('click',()=>{void action().catch(()=>{if(generation===this.generation&&this.active())this.node('community-load-status').textContent='That page could not open. Please try again.';});});actions.append(button);};
      if(profile?.kind==='guest'&&this.options.onAccountAction){
        add('Save my history',()=>this.options.onAccountAction!('signup'));add('Sign in',()=>this.options.onAccountAction!('login'));
      }else if(profile?.kind==='member'&&!profile.displayName&&this.options.onProfileAction)add('Choose public name',this.options.onProfileAction);
      if(actions.childElementCount)surface.append(actions);
    }
  }
  private row(entry:BoardEntry):HTMLElement{
    return this.performanceRow(entry,{rank:String(entry.rank).padStart(2,'0'),rankLabel:`Rank ${entry.rank}`,isYou:entry.isYou,personal:false});
  }
  private performanceRow(performance:Pick<BoardEntry,'displayName'|'mistakes'|'elapsedSeconds'|'hintUsed'|'imported'>,
    options:{rank:string;rankLabel:string;isYou:boolean;personal:boolean}):HTMLElement{
    const row=document.createElement('tr');row.className='community-row';row.dataset.you=String(options.isYou);row.dataset.personal=String(options.personal);
    const cell=(className:string)=>{const node=document.createElement('td');node.className=className;row.append(node);return node;};
    const rank=cell('community-rank');rank.textContent=options.rank;rank.setAttribute('aria-label',options.rankLabel);
    const station=cell('community-name'),avatar=document.createElement('span'),label=document.createElement('span');
    avatar.className='community-avatar';renderPlayerAvatar(avatar,performance.displayName,{size:32});
    label.textContent=performance.displayName;station.append(avatar,label);
    if(options.personal){const badge=document.createElement('small');badge.className='community-personal';badge.textContent='Personal';station.append(badge);}
    else if(options.isYou){const badge=document.createElement('small');badge.className='community-you';badge.textContent=' · you';station.append(badge);}
    if(performance.hintUsed){
      const hint=document.createElement('span');hint.className='community-hint';hint.title='Letter hint used';
      const icon=document.createElement('span');icon.className='station-icon icon-hint';icon.setAttribute('aria-hidden','true');
      const text=document.createElement('span');text.className='sr-only';text.textContent='Letter hint used';hint.append(icon,text);station.append(hint);
    }
    if(performance.imported){const badge=document.createElement('span');badge.className='community-imported';badge.textContent='Saved time';badge.title='Saved time without verified active-play tracking.';station.append(badge);}
    cell('community-mistakes').textContent=String(performance.mistakes);
    const time=document.createElement('time');time.dateTime=`PT${performance.elapsedSeconds}S`;time.textContent=formatElapsed(performance.elapsedSeconds);cell('community-time').append(time);
    return row;
  }



}
