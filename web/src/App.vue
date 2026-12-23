<script setup lang="ts">
import {computed, onMounted,onBeforeUnmount,ref,watch} from 'vue'
import {Archive,ArrowRight,BookOpen,ChevronLeft,ChevronRight,CodeXml,Download,Eye,EyeOff,FileText,Folder,Hash,Image as Picture,KeyRound,LayoutGrid,List,LoaderCircle,LockKeyhole,Menu,Paperclip,Pin,Plus,ReceiptText,RefreshCw,Search,ShieldCheck,Trash2,X} from 'lucide-vue-next'
import type {Kind,Result,Summary} from '../../src/contract.js'
import {api,attachmentUrl,canPreview} from './api'
import EntrySheet from './EntrySheet.vue'
const categories={
  note:{name:'笔记',icon:FileText},image:{name:'图片',icon:Picture},code:{name:'代码',icon:CodeXml},
  account:{name:'账号',icon:KeyRound},subscription:{name:'订阅',icon:ReceiptText},other:{name:'其他',icon:Folder}
}
const kinds=Object.keys(categories) as Kind[]
const nav={all:{name:'全部资料',icon:Archive},pinned:{name:'已置顶',icon:Pin},...categories,trash:{name:'回收站',icon:Trash2}}
type View=keyof typeof nav
const views=['all','pinned',...kinds,'trash'] as View[]
const ready=ref(false), unlocked=ref(false), token=ref(''), show=ref(false), loading=ref(false), error=ref(''),busy=ref(false), menu=ref(false),dialog=ref<HTMLDialogElement>(), exporting=ref(false)
const view=ref<View>('all'), tag=ref(''), q=ref(''), page=ref(0), mode=ref<'grid'|'list'>('grid'), data=ref<Result>(), searchBar=ref<HTMLInputElement>(), sheet=ref<{id?:string,kind?:Kind,tag?:string}>()
const selected=computed(()=>kinds.find(k=>k===view.value))
const title=computed(()=>tag.value?'# '+tag.value:nav[view.value].name)
const first=computed(()=>!q.value && !tag.value && view.value==='all' && data.value?.counts.all===0)
const limit=30
const failedThumbnails=ref(new Set<string>())
let generation=0, delay:number|undefined
const fmt=new Intl.DateTimeFormat('zh-CN',{month:'short',day:'numeric',year:'numeric'})
function displayTime(t:string){
  const d=new Date(t),now=new Date()
  if(d.toDateString()===now.toDateString())return '今天 '+d.toTimeString().slice(0,5)
  return fmt.format(d)
}
const thumbnails=computed(()=>new Map((data.value?.items??[]).flatMap(entry=>{
  const file=entry.kind==='image'?entry.files.find(f=>canPreview(f.mime)&&!failedThumbnails.value.has(f.id)):undefined
  return file ? [[entry.id,{url:attachmentUrl(entry.id,file.id,'thumbnail'),id:file.id}] as const] : []
})))
function thumbnailFailed(event:Event){
  const id=(event.currentTarget as HTMLImageElement).dataset.fileId
  if(id) failedThumbnails.value.add(id)
}
function reset(){
  generation++; clearTimeout(delay); menu.value=false; dialog.value?.close();sheet.value=undefined; data.value=undefined
  unlocked.value=false;token.value='';show.value=false;q.value='';tag.value='';page.value=0;view.value='all';error.value='';loading.value=false;failedThumbnails.value.clear()
}
function message(e:unknown){error.value=e instanceof Error?e.message:'网络异常，请重试'}
async function login(){
  if(busy.value||!token.value)return
  busy.value=true;error.value=''
  try{await api('/api/login',{token:token.value});token.value='';show.value=false;unlocked.value=true;await refresh()}
  catch(e){message(e)}finally{busy.value=false}
}
async function lock(){try{await api('/api/logout',{});reset()}catch(e){message(e)}}
async function refresh(){
  clearTimeout(delay); if(!unlocked.value)return
  const gen=++generation; loading.value=true;error.value=''
  try{
    const result=await api<Result>('/api/search',{q:q.value,tag:tag.value||undefined,kind:selected.value,trash:view.value==='trash',pinned:view.value==='pinned'||undefined,offset:page.value*limit,limit})
    if(gen!==generation)return
    if(page.value&&result.total<=page.value*limit){page.value--;void refresh();return}
    data.value=result
  }catch(e){if(gen===generation)message(e)}finally{if(gen===generation)loading.value=false}
}
watch(q,()=>{if(!unlocked.value)return;generation++;page.value=0;clearTimeout(delay);delay=window.setTimeout(refresh,180)},{flush:'sync'})
function select(name:View,t=''){view.value=name;tag.value=t;q.value='';page.value=0;menu.value=false;window.scrollTo(0,0);void refresh()}
function turn(n:number){page.value+=n;window.scrollTo(0,0);void refresh()}
function create(k?:Kind){sheet.value={kind:k||selected.value,tag:tag.value||undefined}}
async function pin(x:Summary){try{await api('/api/entries/'+x.id+'/pin',{version:x.version,pinned:!x.pinned});await refresh()}catch(e){message(e)}}
async function backup(){
  if(exporting.value)return
  exporting.value=true
  try{
    const r=await fetch('/api/backup',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})
    if(r.status===401){reset();return}
    if(!r.ok)throw new Error('备份未完成，请稍后重试')
    const link=document.createElement('a');link.href=URL.createObjectURL(await r.blob());link.download='private-memory-'+new Date().toISOString().slice(0,10)+'.sqlite';link.click();setTimeout(()=>URL.revokeObjectURL(link.href),30000);dialog.value?.close()
  }catch(e){dialog.value?.close();message(e)}finally{exporting.value=false}
}
function keyboard(e:KeyboardEvent){
  if(!unlocked.value||sheet.value||dialog.value?.open)return
  if(e.key==='Escape')menu.value=false
  if((e.key==='/'&&document.activeElement!==searchBar.value)||((e.metaKey||e.ctrlKey)&&e.key==='k')){e.preventDefault();searchBar.value?.focus()}
}
function onFocus(){if(!sheet.value&&unlocked.value)void refresh()}
onMounted(async()=>{
  window.addEventListener('locked',reset); window.addEventListener('keydown',keyboard);window.addEventListener('focus',onFocus)
  try{await api('/api/session');unlocked.value=true;await refresh()}catch{}finally{ready.value=true}
})
onBeforeUnmount(()=>{window.removeEventListener('locked',reset);window.removeEventListener('keydown',keyboard);window.removeEventListener('focus',onFocus);clearTimeout(delay)})
</script>
<template>
  <div class="opening" v-if="!ready"><img src="/mark.svg" width="48" alt="私人记忆库"/></div>
  <main v-else-if="!unlocked" class="gate">
    <div class="gate-box">
      <div class="art" aria-hidden="true">
        <div class="ring"></div><div class="ring r2"></div>
        <div class="poster"><div class="mini-sky"></div><i></i><i></i></div>
        <div class="paper"><div class="rule"></div><div class="rule"></div><div class="rule"></div><div class="rule"></div></div>
        <div class="book"><div></div><img src="/mark.svg" alt=""><small>PRIVATE MEMORY</small></div>
        <div class="key"><KeyRound :size="33"/></div>
      </div>
      <form class="unlock" @submit.prevent="login">
        <div class="brand"><img src="/mark.svg" alt=""/>私人记忆库</div>
        <h1>欢迎回来</h1><p>输入访问密码，打开你的私人资料。</p>
        <label for="token">访问密码</label>
        <div class="token"><LockKeyhole :size="17"/><input id="token" v-model="token" :type="show?'text':'password'" autocomplete="current-password" placeholder="输入私人库密码" required autocapitalize="off" spellcheck="false"/><button type="button" :aria-label="show?'隐藏密码':'显示密码'" @click="show=!show"><EyeOff v-if="show" :size="18"/><Eye v-else :size="18"/></button></div>
        <div v-if="error" class="alert" role="alert">{{error}}</div>
        <button class="action" :disabled="busy||!token">解锁 <ArrowRight :size="18"/></button>
        <div class="encrypted"><ShieldCheck :size="16"/>资料与附件在本地加密存储</div>
      </form>
    </div>
  </main>
  <div v-else class="library" :class="{showMenu:menu}">
    <button class="shade" v-if="menu" @click="menu=false" aria-label="收起菜单"></button>
    <aside>
      <div class="brand"><img src="/mark.svg" alt=""/>私人记忆库<button class="mobile" aria-label="关闭菜单" @click="menu=false"><X :size="18"/></button></div>
      <nav>
        <template v-for="key in views" :key="key">
          <h3 v-if="key==='note'">分类</h3><div class="line" v-if="key==='trash'"></div>
          <button :data-view="key" :data-kind="key" :class="{current:view===key&&!tag}" @click="select(key)"><component :is="nav[key].icon" :size="18"/>{{nav[key].name}}<small>{{data?.counts[key]||0}}</small></button>
        </template>
        <h3 v-if="data?.tags.length">标签</h3>
        <button v-for="t in data?.tags" :key="t.name" class="label" :class="{current:tag===t.name}" @click="select('all',t.name)"><Hash :size="16"/><span>{{t.name}}</span><small>{{t.count}}</small></button>
      </nav>
      <div class="bottom"><button @click="menu=false;dialog?.showModal()"><Download :size="17"/>备份资料</button><button @click="lock"><LockKeyhole :size="16"/>锁定</button></div>
    </aside>
    <main class="workspace">
      <header class="top">
        <button class="mobile" aria-label="打开菜单" @click="menu=true"><Menu :size="22"/></button>
        <div class="find"><Search :size="19"/><input id="search" v-model="q" placeholder="搜索资料，可以直接描述要找的内容" aria-label="搜索资料" autocomplete="off" maxlength="200" spellcheck="false" @keydown.esc="q=''"/><button v-if="q" @click="q=''" aria-label="清空搜索"><X :size="16"/></button><kbd v-else>/</kbd></div>
        <button id="new-entry" class="action" @click="create()"><Plus :size="19"/>新建<span>资料</span></button>
      </header>
      <section class="desk">
        <div class="sectionTitle"><h1>{{title}}</h1><span v-if="data" class="count">{{data.total}}</span><button class="refresh" @click="refresh" aria-label="刷新资料" title="刷新"><RefreshCw :size="15" :class="{spin:loading}"/></button>
          <div class="toggle"><button @click="mode='grid'" :aria-pressed="mode==='grid'" title="卡片视图"><LayoutGrid :size="16"/></button><button @click="mode='list'" :aria-pressed="mode==='list'" title="列表视图"><List :size="18"/></button></div>
        </div>
        <p v-if="error" class="alert" role="alert">{{error}}</p>
        <div v-if="first" class="empty intro">
          <div class="empty-illustration"><div><Picture :size="30"/></div><div><FileText :size="36"/></div><div><CodeXml :size="30"/></div></div>
          <h2>从第一条资料开始</h2><p>选择想保存的内容，或请你的助手帮你存到私人库。</p>
          <div class="choices"><button v-for="key in kinds" :key="key" :data-kind="key" @click="create(key)"><component :is="nav[key].icon" :size="23"/>{{nav[key].name}}</button></div>
        </div>
        <div v-else-if="data && !data.total" class="empty">
          <component :is="q?Search:nav[view].icon" :size="32"/>
          <h2>{{q?'没有找到匹配的资料':view==='trash'?'回收站是空的':view==='pinned'?'还没有置顶资料':'这里还没有资料'}}</h2>
          <p v-if="q">试试简短的关键词，或换个说法。</p><button v-if="q" class="link" @click="q=''">清空搜索</button><button v-else class="link" @click="select('all')">查看全部资料</button>
        </div>
        <div v-else class="records" :class="mode">
          <article v-for="entry in data?.items" :key="entry.id" :data-kind="entry.kind">
            <button class="open" @click="sheet={id:entry.id}">
              <span class="kind"><component :is="nav[entry.kind].icon" :size="17"/><span>{{nav[entry.kind].name}}</span></span>
              <span class="summary"><strong>{{entry.title}}</strong>
                <img v-if="mode==='grid' && thumbnails.has(entry.id)" loading="lazy" decoding="async" alt="" :src="thumbnails.get(entry.id)!.url" :data-file-id="thumbnails.get(entry.id)!.id" @error="thumbnailFailed"/>
                <span v-else-if="entry.kind==='account'||entry.kind==='subscription'" class="hiddenText"><LockKeyhole :size="13"/>正文已收起</span>
                <span v-else-if="entry.preview" class="excerpt">{{entry.preview}}</span>
              </span>
              <span class="tags"><span v-for="t in entry.tags.slice(0,3)" :key="t">{{t}}</span></span>
              <span class="info"><time>{{displayTime(entry.updatedAt)}}</time><span v-if="entry.files.length"><Paperclip :size="13"/>{{entry.files.length}}</span></span>
            </button>
            <button v-if="!entry.deletedAt" class="pin" :class="{active:entry.pinned}" :aria-label="entry.pinned?'取消置顶':'置顶'" :title="entry.pinned?'取消置顶':'置顶'" @click="pin(entry)"><Pin :size="16"/></button>
          </article>
        </div>
        <div class="pager" v-if="data && data.total>limit"><button :disabled="page<=0" @click="turn(-1)" aria-label="上一页"><ChevronLeft/></button>{{page+1}} / {{Math.ceil(data.total/limit)}}<button :disabled="(page+1)*limit>=data.total" @click="turn(1)" aria-label="下一页"><ChevronRight/></button></div>
      </section>
    </main>
    <EntrySheet v-if="sheet" :entry-id="sheet.id" :initial-kind="sheet.kind" :initial-tag="sheet.tag" @changed="refresh" @close="sheet=undefined"/>
    <dialog class="backup" ref="dialog"><BookOpen :size="26"/><h2>下载加密备份</h2><p>包含正文、附件、版本历史和回收站里的资料。恢复时需要单独保管的密钥文件 recovery.key。</p><p>服务每天自动备份一次，保留最近 7 份。下载的副本由你保管。</p><div><button @click="dialog?.close()">关闭</button><button class="action" :disabled="exporting" @click="backup"><LoaderCircle class="spin" v-if="exporting" :size="16"/>{{exporting?'正在备份':'下载备份'}}</button></div></dialog>
  </div>
</template>
