<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  ArrowDownToLine, ArrowDownUp, ArrowLeft, Check, ChevronDown, ChevronRight, CodeXml, Copy, ExternalLink, Eye, EyeOff,
  File as FileIcon, FileText, FolderOpen, History, Image as ImageIcon, KeyRound, LoaderCircle, NotebookPen, Paperclip,
  Pencil, Pin, Plus, ReceiptText, RotateCcw, ShieldCheck, Trash2, TriangleAlert, X,
} from 'lucide-vue-next'
import type { Attachment, Draft, Entry, Kind } from '../../src/contract.js'
import { api, attachmentUrl, canPreview, type ImageVariant } from './api'

const props = defineProps<{entryId?: string, initialKind?: Kind, initialTag?: string}>()
const emit = defineEmits<{close:[], changed:[]}>()
const typeInfo = {
  note:{label:'笔记', icon:NotebookPen}, image:{label:'图片',icon:ImageIcon}, code:{label:'代码',icon:CodeXml},
  account:{label:'账号',icon:KeyRound}, subscription:{label:'订阅',icon:ReceiptText}, other:{label:'其他',icon:FolderOpen},
} satisfies Record<Kind,{label:string, icon:unknown}>
const kinds = Object.keys(typeInfo) as Kind[]
const textLimit = 500000
const fileLimit = 24 * 1024 * 1024
const pageSize = 20
type HistoryPage = {items:Pick<Entry,'version'|'updatedAt'|'kind'|'title'|'deletedAt'|'pinned'>[],total:number}
const dialog = ref<HTMLDialogElement>()
const scroller = ref<HTMLElement>()
const heading = ref<HTMLElement>()
const filePicker = ref<HTMLInputElement>()
const textPicker = ref<HTMLInputElement>()
const returnButton = ref<HTMLButtonElement>()
const title = ref('')
const kind = ref<Kind>(props.initialKind || 'note')
const body = ref('')
const tags = ref<string[]>(props.initialTag ? [props.initialTag] : [])
const pinned = ref(false)
const tagInput = ref('')
const files = ref<Attachment[]>([])
const pending = ref<File[]>([])
const entry = ref<Entry>()
const revision = ref<Entry>()
const historyOpen = ref(false)
const history = ref<HistoryPage>()
const historyPage = ref(0)
const picture = ref<Attachment>()
const pictureFailed = ref(false)
const thumbnailFailures = ref(new Set<string>())
const shown = computed(() => revision.value ?? entry.value)
const shownKind = computed(() => revision.value?.kind ?? kind.value)
let pictureScroll=0
const editing = ref(!props.entryId)
const revealing = ref(false)
const loading = ref(Boolean(props.entryId))
const busy = ref(false)
const dragging = ref(false)
const error = ref('')
const notice = ref('')
const confirm = ref<'discard'|'cancel-edit'|'trash'|'purge'|'revision'>()
watch(confirm, async (value) => { if (value) { await nextTick(); returnButton.value?.focus() } })
const sensitive = computed(() => shownKind.value === 'account' || shownKind.value === 'subscription')
const exact = computed(() => shownKind.value === 'code' || sensitive.value)
const type = computed(() => typeInfo[shownKind.value])
const sheetTitle = computed(() => {
  if (picture.value) return '图片预览'
  if (editing.value) return entry.value ? '编辑资料' : '新建资料'
  if (revision.value) return '历史版本'
  if (historyOpen.value) return '版本历史'
  return entry.value?.deletedAt ? '回收站详情' : '资料详情'
})
const visual = (value:string) => value.replace(/\r\n?/g,'\n')
const visualBody = computed(() => visual(body.value))
const allSize = computed(() => files.value.reduce((n,f)=>n+f.size,0) + pending.value.reduce((n,f)=>n+f.size,0))
const dirty = computed(() => editing.value && (
  title.value !== (entry.value?.title || '') || body.value !== (entry.value?.body || '') ||
  kind.value !== (entry.value?.kind || props.initialKind || 'note') ||
  pinned.value !== (entry.value?.pinned || false) || pending.value.length > 0 || !!tagInput.value.trim() ||
  JSON.stringify(tags.value) !== JSON.stringify(entry.value?.tags || (props.initialTag ? [props.initialTag] : [])) ||
  files.value.some((file,index)=>file.id !== entry.value?.files[index]?.id) ||
  files.value.length !== (entry.value?.files.length || 0)
))

const dateFormat = new Intl.DateTimeFormat('zh-CN',{dateStyle:'medium',timeStyle:'short'})
const byteFormat = new Intl.NumberFormat('zh-CN',{maximumFractionDigits:1})
const countFormat = new Intl.NumberFormat('zh-CN')
function stamp(value:string) { const d = new Date(value); return Number.isNaN(d.getTime()) ? value : dateFormat.format(d) }
function size(value:number) {
  if (value >= 1024 * 1024) return byteFormat.format(value / (1024 * 1024)) + ' MiB'
  if (value >= 1024) return byteFormat.format(value / 1024) + ' KiB'
  return value + ' B'
}
function fileUrl(file:Attachment, variant:ImageVariant='original', download=false) {
  return attachmentUrl(shown.value!.id,file.id,variant,revision.value?.version,download)
}
async function focusTitle() {
  await nextTick()
  scroller.value?.scrollTo(0,0)
  heading.value?.focus({preventScroll:true})
}
function openPicture(file:Attachment) {
  pictureScroll=scroller.value?.scrollTop ?? 0
  pictureFailed.value=false
  picture.value=file
  void focusTitle()
}
async function closePicture() {
  const id=picture.value?.id
  picture.value=undefined
  await nextTick()
  if (id) {
    scroller.value?.scrollTo(0,pictureScroll)
    // The image card is recreated when the preview closes.
    const trigger=scroller.value?.querySelector<HTMLButtonElement>('[data-file-id="'+CSS.escape(id)+'"]')
    trigger?.focus({preventScroll:true})
  }
}
function resetReadState() {
  error.value=''; notice.value=''; revealing.value=false
}
async function openHistory(page=0) {
  if (!entry.value || busy.value) return
  const entryId=entry.value.id
  historyOpen.value=true; revision.value=undefined; history.value=undefined; historyPage.value=page
  resetReadState()
  busy.value=true
  void focusTitle()
  try { history.value=await api<HistoryPage>('/api/entries/'+entryId+'/history?offset='+(page*pageSize)+'&limit='+pageSize) }
  catch (e) { showError(e) }
  finally { busy.value=false }
}
async function openRevision(version:number) {
  if (!entry.value || busy.value) return
  busy.value=true; resetReadState()
  try {
    revision.value=await api<Entry>('/api/entries/'+entry.value.id+'/history/'+version)
    void focusTitle()
  } catch (e) { showError(e) }
  finally { busy.value=false }
}
function backFromRevision() {
  revision.value=undefined; resetReadState(); void focusTitle()
}
async function showCurrent() {
  historyOpen.value=false; revision.value=undefined; resetReadState(); void focusTitle()
  if (entry.value) {
    // Refresh the concurrency version if another client edited while history was open.
    busy.value=true
    try { adopt(await api<Entry>('/api/entries/'+entry.value.id)) }
    catch (e) { showError(e) }
    finally { busy.value=false }
  }
}
async function restoreRevision() {
  if (!entry.value || entry.value.deletedAt || !revision.value || busy.value) return
  const {id,version}=entry.value, target=revision.value.version
  busy.value=true; confirm.value=undefined; resetReadState()
  try {
    adopt(await api<Entry>('/api/entries/'+id+'/history/'+target+'/restore',{version}))
    historyOpen.value=false; revision.value=undefined
    notice.value='已恢复版本 '+target
    void focusTitle()
    emit('changed')
  } catch (e) { showError(e) }
  finally { busy.value=false }
}
function showError(e:unknown) { error.value = e instanceof Error ? e.message : '操作失败，请重试。'; notice.value = '' }
function adopt(data:Entry) {
  entry.value=data; title.value=data.title; kind.value=data.kind; body.value=data.body
  tags.value=[...data.tags]; pinned.value=data.pinned; files.value=[...data.files]; tagInput.value=''; pending.value=[]
}
async function load() {
  if (!props.entryId) return
  loading.value=true; error.value=''
  try { adopt(await api<Entry>('/api/entries/'+props.entryId)) }
  catch (e) { showError(e) }
  finally { loading.value=false }
}
onMounted(async () => { dialog.value?.showModal(); await load() })
onBeforeUnmount(() => { if (dialog.value?.open) dialog.value.close() })

function requestClose() {
  if (busy.value) return
  if (confirm.value) { confirm.value=undefined; return }
  if (dirty.value) { confirm.value='discard'; return }
  emit('close')
}
function escapeSheet() {
  if (busy.value || confirm.value || dirty.value) { requestClose(); return }
  if (picture.value) { void closePicture(); return }
  if (revision.value) { backFromRevision(); return }
  if (historyOpen.value) { void showCurrent(); return }
  requestClose()
}
function cancelEdit() {
  if (busy.value) return
  if (!entry.value) { requestClose(); return }
  if (dirty.value) { confirm.value='cancel-edit'; return }
  backToView()
}
function backToView() {
  if (entry.value) adopt(entry.value)
  editing.value=false; revealing.value=false; error.value=''; confirm.value=undefined
}
function startEdit() {
  editing.value=true; revealing.value=false; error.value=''; notice.value=''; scroller.value?.scrollTo(0,0)
}
function onBackdrop(event:MouseEvent) { if (event.target === dialog.value) requestClose() }

function pushTag() {
  const value = tagInput.value.trim()
  if (!value) { tagInput.value=''; return }
  if (!tags.value.includes(value)) {
    if (tags.value.length>=20) throw new Error('每条资料最多添加 20 个标签。')
    if (value.length>60) throw new Error('标签最多 60 个字符。')
    tags.value.push(value)
  }
  tagInput.value=''
}
function addTag() { try { pushTag(); error.value='' } catch (e) { showError(e) } }

// A textarea exposes normalized LF offsets. Convert those offsets into the stored string.
// Keep the segments outside the edited range intact, even in files with mixed line endings.
function rawRange(raw:string,start:number,end:number):[number,number] {
  let pos=0, cursor=0, left=0
  for (;pos<end && cursor<raw.length;pos++) {
    if (pos===start) left=cursor
    cursor+=raw[cursor]==='\r' && raw[cursor+1]==='\n' ? 2 : 1
  }
  return [start===end ? cursor : left,cursor]
}
function onBodyInput(event:Event) {
  const field = event.target as HTMLTextAreaElement
  const previous = visualBody.value
  const next = field.value
  if (previous===next) return
  let left=0, oldEnd=previous.length, newEnd=next.length
  while (left<oldEnd && left<newEnd && previous[left]===next[left]) left++
  while (oldEnd>left && newEnd>left && previous[oldEnd-1]===next[newEnd-1]) { oldEnd--; newEnd-- }
  const [from,to]=rawRange(body.value,left,oldEnd)
  const eol=body.value.match(/\r\n|\r|\n/)?.[0] || '\n'
  body.value=body.value.slice(0,from)+next.slice(left,newEnd).replace(/\n/g,eol)+body.value.slice(to)
}
async function onBodyPaste(event:ClipboardEvent) {
  const clip=event.clipboardData
  if (!clip?.types.includes('text/plain')) return
  event.preventDefault()
  const text=clip.getData('text/plain')
  const field=event.target as HTMLTextAreaElement
  const caret=field.selectionStart
  const [from,to]=rawRange(body.value,caret,field.selectionEnd)
  if (body.value.length-(to-from)+text.length>textLimit) {
    showError(new Error('粘贴后正文超过 50 万字符，未修改内容。')); return
  }
  body.value=body.value.slice(0,from)+text+body.value.slice(to)
  await nextTick()
  const end=caret+visual(text).length
  field.setSelectionRange(end,end)
}
async function importBody(event:Event) {
  const input=event.target as HTMLInputElement
  const file=input.files?.item(0)
  input.value=''
  if (!file) return
  try {
    if (file.size>textLimit*4+4) throw new Error('文件超过正文长度上限。')
    const value=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await file.arrayBuffer())
    if (value.length>textLimit) throw new Error('文件超过正文长度上限。')
    body.value=value; error.value=''; notice.value='已导入正文，请检查后保存。'
  } catch(e) { showError(e instanceof TypeError ? new Error('请选择使用 UTF-8 编码的文本文件。') : e) }
}
function addFiles(selected:File[]) {
  if (busy.value || !selected.length) return
  if (files.value.length+pending.value.length+selected.length>12) { showError(new Error('每条资料最多添加 12 个附件。')); return }
  if (selected.some(file=>!file.size || file.name.length>240)) { showError(new Error('附件不能为空，文件名最多 240 个字符。')); return }
  if (selected.reduce((n,f)=>n+f.size,allSize.value)>fileLimit) { showError(new Error('每条资料的附件总大小不得超过 24 MiB。')); return }
  pending.value.push(...selected); error.value=''
}
function selectFiles(event:Event) {
  const field=event.target as HTMLInputElement
  addFiles(Array.from(field.files || []))
  field.value=''
}
function dropFiles(event:DragEvent) { dragging.value=false; addFiles(Array.from(event.dataTransfer?.files || [])) }
function encode(file:File):Promise<{name:string,base64:string}> {
  return new Promise((resolve,reject)=>{
    const reader = new FileReader()
    reader.onerror=()=>reject(new Error('无法读取 '+file.name+'，请重新选择。'))
    reader.onload=()=>resolve({name:file.name,base64:String(reader.result).split(',',2)[1] || ''})
    reader.readAsDataURL(file)
  })
}
async function save() {
  if (busy.value) return
  error.value=''; notice.value=''
  if (!title.value.trim()) { showError(new Error('请填写标题。')); return }
  if (body.value.length>textLimit) { showError(new Error('正文最多 50 万字符。')); return }
  busy.value=true
  try {
    pushTag()
    const draft:Draft={title:title.value,kind:kind.value,body:body.value,tags:[...tags.value],pinned:pinned.value,
      files:[...files.value.map(({id})=>({id})),...await Promise.all(pending.value.map(encode))]}
    const saved=entry.value ? await api<Entry>('/api/entries/'+entry.value.id,{...draft,version:entry.value.version}) : await api<Entry>('/api/entries',draft)
    adopt(saved); backToView(); notice.value='已保存'; scroller.value?.scrollTo(0,0); emit('changed')
  } catch (e) { showError(e) }
  finally { busy.value=false }
}
async function act(action:'pin'|'trash'|'restore'|'purge') {
  if (!entry.value || busy.value) return
  busy.value=true; error.value=''; notice.value=''; confirm.value=undefined
  try {
    const path='/api/entries/'+entry.value.id+'/'+action
    const data={version:entry.value.version,...(action==='pin' ? {pinned:!entry.value.pinned} : {})}
    if (action==='purge') { await api(path,data); emit('changed'); emit('close'); return }
    adopt(await api<Entry>(path,data))
    notice.value=action==='trash' ? '已移到回收站' : action==='restore' ? '已恢复资料' : entry.value.pinned ? '已置顶' : '已取消置顶'
    emit('changed')
  } catch (e) { showError(e) }
  finally { busy.value=false }
}
function confirmAction() {
  switch(confirm.value) {
    case 'discard': emit('close'); break
    case 'cancel-edit': backToView(); break
    case 'trash': void act('trash'); break
    case 'purge': void act('purge'); break
    case 'revision': void restoreRevision(); break
  }
}
const confirmTitle=computed(()=>({discard:'放弃未保存的修改？','cancel-edit':'放弃未保存的修改？',trash:'移到回收站？',purge:'永久删除这条资料？',revision:'恢复这个历史版本？'})[confirm.value || 'discard'])
const confirmDescription=computed(()=>({discard:'本次编辑和已选附件将不会保存。','cancel-edit':'本次编辑和已选附件将不会保存。',trash:'资料将从普通搜索结果中移除，可以在回收站恢复。',purge:'这条资料、版本历史及附件将从当前库中删除。已导出的备份可能仍包含资料。',revision:'恢复后将生成新版本，当前内容也会保留在版本历史中。'})[confirm.value || 'discard'])
const confirmLabel=computed(()=>({discard:'放弃修改','cancel-edit':'放弃修改',trash:'移到回收站',purge:'永久删除',revision:'确认恢复'})[confirm.value || 'discard'])
async function copyRaw() {
  if (!shown.value) return
  try { await navigator.clipboard.writeText(shown.value.body); error.value=''; notice.value='已复制原文' }
  catch { showError(new Error('浏览器没有允许复制，可以下载原文。')) }
}
function downloadRaw() {
  if (!shown.value) return
  const url=URL.createObjectURL(new Blob([shown.value.body],{type:'text/plain;charset=utf-8'}))
  const link=document.createElement('a')
  link.href=url; link.download=(shown.value.title.replace(/[\\/:*?"<>|\p{Cc}]/gu,'_').slice(0,85) || '原文')+'.txt'
  link.click(); window.setTimeout(()=>URL.revokeObjectURL(url),2000)
}
</script>

<template>
  <dialog ref="dialog" class="sheet" aria-labelledby="sheet-title" @cancel.prevent="escapeSheet" @click="onBackdrop">
    <article class="sheet-frame" @dragover.prevent @drop.prevent>
      <header class="sheet-head">
        <span class="type-icon" :data-kind="shownKind"><component :is="type.icon" :size="20" :stroke-width="1.8" /></span>
        <div class="head-text">
          <div class="eyebrow">我的资料 <span aria-hidden="true">/</span> {{ type.label }}</div>
          <h2 id="sheet-title" ref="heading" tabindex="-1">{{ sheetTitle }}</h2>
        </div>
        <button type="button" class="icon-button close-button" title="关闭" aria-label="关闭资料窗口" :disabled="busy" @click="requestClose"><X :size="20" /></button>
      </header>

      <div ref="scroller" class="sheet-scroll">
        <div v-if="loading" class="state" aria-live="polite"><LoaderCircle class="spin" :size="24" />正在读取资料</div>
        <div v-else-if="!editing && !entry" class="state"><TriangleAlert :size="24" /><p role="alert">{{ error || '无法读取资料。' }}</p><button type="button" class="button" @click="load">重试</button></div>
        <form v-else-if="editing" id="entry-form" class="editor" autocomplete="off" @submit.prevent="save">
          <fieldset :disabled="busy || Boolean(confirm)">
            <label class="field-label" for="entry-title">标题</label>
            <input id="entry-title" v-model="title" type="text" maxlength="250" placeholder="给这条资料一个容易找到的标题" required spellcheck="false" />
            <div class="editor-row">
              <div>
                <label class="field-label" for="entry-kind">类型</label>
                <label class="select-wrap" for="entry-kind"><component :is="type.icon" :size="16" /><select id="entry-kind" v-model="kind"><option v-for="option in kinds" :key="option" :value="option">{{ typeInfo[option].label }}</option></select><ChevronDown :size="14" /></label>
              </div>
              <label class="pin-choice"><input v-model="pinned" type="checkbox"/><Pin :size="16" />置顶资料</label>
            </div>
            <div>
              <div class="section-line"><label class="field-label" for="entry-body">正文</label>
                <button type="button" class="subtle" title="用 UTF-8 文本文件替换当前正文" @click="textPicker?.click()"><ArrowDownUp :size="14" />导入正文</button>
                <input ref="textPicker" class="hidden" type="file" @change="importBody" />
              </div>
              <textarea id="entry-body" :class="{mono:exact}" :value="visualBody" :placeholder="exact ? '粘贴原文，保留换行、缩进和空格' : '记录你想留下的内容…'" :maxlength="textLimit" spellcheck="false" autocapitalize="off" @input="onBodyInput" @paste="onBodyPaste" />
              <div class="field-hint"><span>{{ exact ? '会按原样保存正文。可下载文本核对字节。' : '以纯文本保存，支持多行内容。' }}</span><span v-if="body.length">{{ countFormat.format(body.length) }} 字符</span></div>
            </div>
            <div>
              <label class="field-label" for="entry-tag">标签</label>
              <div class="tag-set" v-if="tags.length"><span class="tag" v-for="tag in tags" :key="tag"><span>{{ tag }}</span><button type="button" :aria-label="'移除标签 '+tag" @click="tags=tags.filter(item=>item!==tag)"><X :size="12" /></button></span></div>
              <div class="tag-field"><input id="entry-tag" v-model="tagInput" type="text" maxlength="60" placeholder="例如：收藏、个人项目" @keydown.enter.prevent="addTag" /><button type="button" class="button" :disabled="!tagInput.trim()" @click="addTag"><Plus :size="15" />添加</button></div>
            </div>
            <div>
              <div class="section-line"><span class="field-label">附件</span><span class="small muted">{{ files.length+pending.length ? size(allSize)+' / 24 MiB' : '单条最多 24 MiB' }}</span></div>
              <input ref="filePicker" class="hidden" type="file" multiple @change="selectFiles" />
              <button type="button" class="drop-zone" :class="{over:dragging}" @click="filePicker?.click()" @dragover.prevent="dragging=true" @dragleave="dragging=false" @drop.prevent="dropFiles"><Paperclip :size="18" /><span><strong>选择附件</strong> <span class="muted">或拖到这里</span></span></button>
              <ul v-if="files.length || pending.length" class="pending-list">
                <li v-for="file in files" :key="file.id"><FileIcon :size="16"/><span>{{ file.name }}<small>{{ size(file.size) }}</small></span><button class="icon-button" type="button" :aria-label="'移除附件 '+file.name" @click="files=files.filter(item=>item.id!==file.id)"><X :size="16"/></button></li>
                <li v-for="(file,index) in pending" :key="file.name+'-'+index"><FileIcon :size="16"/><span>{{ file.name }}<small>{{ size(file.size) }} · 待保存</small></span><button class="icon-button" type="button" :aria-label="'移除待保存附件 '+file.name" @click="pending.splice(index,1)"><X :size="16"/></button></li>
              </ul>
            </div>
          </fieldset>
        </form>
        <section v-else-if="picture" class="preview-panel" aria-labelledby="sheet-title">
          <div class="section-line preview-toolbar">
            <button type="button" class="button" aria-label="关闭图片预览" @click="closePicture"><ArrowLeft :size="16" />返回</button>
            <div class="inline-actions">
              <a class="subtle" :href="fileUrl(picture)" target="_blank" rel="noopener noreferrer"><ExternalLink :size="15" />查看原图</a>
              <a class="button primary" :href="fileUrl(picture,'original',true)" download :aria-label="'下载原图 '+picture.name"><ArrowDownToLine :size="16" />下载原图</a>
            </div>
          </div>
          <p class="preview-name" :title="picture.name">{{ picture.name }} <span class="small muted">{{ size(picture.size) }}</span></p>
          <div class="preview-image">
            <p v-if="pictureFailed" class="muted" role="status">无法生成预览，可以下载原图查看。</p>
            <img v-else :src="fileUrl(picture,'preview')" :alt="picture.name" decoding="async" @error="pictureFailed=true" />
          </div>
        </section>
        <section v-else-if="historyOpen && !revision && entry" class="history-panel" aria-labelledby="sheet-title" :aria-busy="busy">
          <div class="section-line history-toolbar">
            <button type="button" class="button" :disabled="busy" @click="showCurrent"><ArrowLeft :size="16" />返回当前资料</button>
            <span class="version-label">当前版本 {{ entry.version }}</span>
          </div>
          <p class="history-caption muted">{{ entry.title }}</p>
          <div v-if="!history && busy" class="state" aria-live="polite"><LoaderCircle class="spin" :size="22" />正在读取版本历史</div>
          <button v-else-if="!history" type="button" class="button" @click="openHistory(historyPage)">重试</button>
          <p v-else-if="!history.items.length" class="empty-body muted">这条资料还没有历史版本。</p>
          <template v-else>
            <ul class="history-list">
              <li v-for="item in history.items" :key="item.version">
                <button type="button" :disabled="busy" :aria-label="'版本 '+item.version" :aria-describedby="'revision-meta-'+item.version" @click="openRevision(item.version)">
                  <span class="history-summary">
                    <span class="history-row"><strong>版本 {{ item.version }}</strong><time :datetime="item.updatedAt">{{ stamp(item.updatedAt) }}</time></span>
                    <span class="history-row" :id="'revision-meta-'+item.version"><span>{{ item.title }}</span><span class="muted">{{ typeInfo[item.kind].label }}<template v-if="item.deletedAt"> · 回收站</template><template v-else-if="item.pinned"> · 置顶</template></span></span>
                  </span>
                  <ChevronRight :size="18" />
                </button>
              </li>
            </ul>
            <div v-if="history.total>pageSize" class="history-pages">
              <button type="button" class="button" :disabled="busy || historyPage===0" @click="openHistory(historyPage-1)">上一页</button>
              <span class="small muted">{{ historyPage+1 }} / {{ Math.ceil(history.total/pageSize) }}</span>
              <button type="button" class="button" :disabled="busy || (historyPage+1)*pageSize>=history.total" @click="openHistory(historyPage+1)">下一页</button>
            </div>
          </template>
        </section>
        <section v-else-if="shown" class="entry-content">
          <div v-if="revision" class="section-line history-toolbar">
            <button type="button" class="button" :disabled="busy || Boolean(confirm)" @click="backFromRevision"><ArrowLeft :size="16" />返回版本列表</button>
            <span class="version-label">历史版本 {{ revision.version }}</span>
          </div>
          <div v-if="shown.deletedAt" class="trash-banner"><Trash2 :size="17" /><span>{{ revision ? '此版本位于回收站' : '已移到回收站' }} · {{ stamp(shown.deletedAt) }}</span></div>
          <h3 class="entry-title">{{ shown.title }}</h3>
          <div class="section-line record-meta">
            <div class="meta"><span>{{ type.label }}</span><span class="dot">·</span><time :datetime="shown.updatedAt">{{ stamp(shown.updatedAt) }} 更新</time><template v-if="shown.pinned"><span class="dot">·</span><span class="pin-meta"><Pin :size="13" />已置顶</span></template></div>
            <button v-if="!revision" type="button" class="button history-button" :disabled="busy || Boolean(confirm)" @click="openHistory()"><History :size="16" />版本历史</button>
          </div>
          <div v-if="shown.tags.length" class="tag-set"><span v-for="tag in shown.tags" :key="tag" class="tag">{{ tag }}</span></div>

          <div class="body-panel">
            <div class="section-line"><h4><FileText :size="16" />正文</h4><div v-if="shown.body && (!sensitive || revealing)" class="inline-actions">
              <button type="button" class="subtle" title="复制原文" @click="copyRaw"><Copy :size="15"/>复制<span class="wide">原文</span></button>
              <button type="button" class="subtle" title="下载 UTF-8 原文" @click="downloadRaw"><ArrowDownToLine :size="15"/>下载</button>
              <button v-if="sensitive" type="button" class="subtle" @click="revealing=false"><EyeOff :size="15" />隐藏</button>
            </div></div>
            <div v-if="sensitive && !revealing && shown.body" class="sealed"><p><ShieldCheck :size="16" />正文已收起，展开后可以查看原文。</p><button type="button" class="button" @click="revealing=true"><Eye :size="16" />显示正文</button></div>
            <pre v-else-if="shown.body" class="raw-text" :class="{mono:exact}" v-text="shown.body" />
            <p v-else class="empty-body muted">没有填写正文。</p>
          </div>

          <div v-if="shown.files.length" class="file-panel">
            <div class="section-line"><h4><Paperclip :size="16" />附件</h4><span class="small muted">{{ shown.files.length }} 个原始文件</span></div>
            <ul class="file-grid">
              <li v-for="file in shown.files" :key="file.id">
                <button v-if="canPreview(file.mime)" type="button" class="picture" :data-file-id="file.id" :aria-label="'预览 '+file.name" :disabled="busy || Boolean(confirm)" @click="openPicture(file)">
                  <img v-if="!thumbnailFailures.has(fileUrl(file,'thumbnail'))" :src="fileUrl(file,'thumbnail')" :alt="file.name" loading="lazy" decoding="async" @error="thumbnailFailures.add(fileUrl(file,'thumbnail'))" />
                  <span v-else class="thumbnail-fallback"><ImageIcon :size="23" />查看图片</span>
                  <span class="picture-label" aria-hidden="true">预览</span>
                </button>
                <div class="file-row"><div class="file-glyph"><component :is="canPreview(file.mime) ? ImageIcon : FileIcon" :size="18" /></div><div class="file-info"><span :title="file.name">{{ file.name }}</span><small>{{ size(file.size) }}</small></div><a :href="fileUrl(file,'original',true)" download class="icon-button" :title="'下载 '+file.name" :aria-label="'下载 '+file.name"><ArrowDownToLine :size="17" /></a></div>
                <details class="file-hash"><summary>SHA-256</summary><code>{{ file.sha256 }}</code></details>
              </li>
            </ul>
          </div>
        </section>
      </div>

      <footer v-if="!picture && (editing || entry) && (!historyOpen || revision || error)" class="sheet-foot">
        <div v-if="confirm" class="confirm-box" role="alert">
          <div><TriangleAlert :size="18" /><strong>{{ confirmTitle }}</strong></div><p>{{ confirmDescription }}</p>
          <div class="actions"><button ref="returnButton" type="button" class="button" @click="confirm=undefined">返回</button><button type="button" class="button" :class="confirm==='revision' ? 'primary' : 'danger'" :disabled="busy" @click="confirmAction">{{ confirmLabel }}</button></div>
        </div>
        <p v-else-if="error" class="message bad" role="alert"><TriangleAlert :size="16" />{{ error }}</p>
        <p v-else-if="notice" class="message good" role="status"><Check :size="16" />{{ notice }}</p>
        <div v-if="!confirm && editing" class="footer-row">
          <span class="foot-hint">{{ dirty ? '有未保存的修改' : '点击保存后才会写入' }}</span>
          <div class="actions"><button type="button" class="button" :disabled="busy" @click="cancelEdit">取消</button><button type="submit" form="entry-form" class="button primary" :disabled="busy"><LoaderCircle v-if="busy" class="spin" :size="16" /><Check v-else :size="16" />{{ busy ? '保存中…' : '保存' }}</button></div>
        </div>
        <div v-else-if="!confirm && revision" class="footer-row">
          <p class="revision-hint muted">{{ entry?.deletedAt ? '从回收站恢复资料后，可以恢复历史版本。' : '恢复会保留当前版本。' }}</p>
          <button v-if="!entry?.deletedAt" type="button" class="button primary" :disabled="busy" @click="confirm='revision'"><RotateCcw :size="16" />恢复此版本</button>
        </div>
        <div v-else-if="!confirm && !historyOpen && entry?.deletedAt" class="footer-row">
          <button type="button" class="button text-danger" :disabled="busy" @click="confirm='purge'"><Trash2 :size="16" />永久删除</button>
          <button type="button" class="button primary" :disabled="busy" @click="act('restore')"><RotateCcw :size="16" />恢复资料</button>
        </div>
        <div v-else-if="!confirm && !historyOpen && entry" class="footer-row">
          <button type="button" class="button text-danger trash-action" :disabled="busy" @click="confirm='trash'"><Trash2 :size="16" /><span>移到回收站</span></button>
          <div class="actions"><button type="button" class="button" :class="{'pin-active':entry.pinned}" :disabled="busy" @click="act('pin')"><Pin :size="16" />{{ entry.pinned ? '取消置顶' : '置顶' }}</button><button type="button" class="button primary" :disabled="busy" @click="startEdit"><Pencil :size="16" />编辑</button></div>
        </div>
      </footer>
    </article>
  </dialog>
</template>

<style scoped>
.sheet{--ink:#201e29;--muted:#666372;--line:#e7e4ed;--paper:#fdfcfa;--purple:#5b4cea;--purple-dark:#4537d4;--purple-bg:#eeebff;--danger:#af3349;--radius:11px;position:fixed;inset:0 0 0 auto;margin:0;padding:0;border:0;width:min(100vw,632px);height:100%;height:100dvh;max-width:none;max-height:none;overflow:hidden;background:var(--paper);color:var(--ink);box-shadow:-16px 0 80px #17132e26}
.sheet[open]{animation:enter .16s ease-out}
.sheet::backdrop{background:#211c3b55;backdrop-filter:blur(2px)}
@keyframes enter{from{transform:translateX(18px);opacity:.55}to{transform:translateX(0);opacity:1}}
.sheet-frame{display:flex;height:100%;flex-direction:column;overflow:hidden;font-size:14px;line-height:1.55}
.sheet-head{display:flex;align-items:center;gap:14px;padding:20px 26px;border-bottom:1px solid var(--line);background:#fffefa}
.type-icon{display:grid;place-items:center;flex:0 0 43px;height:43px;border-radius:13px;color:var(--purple-dark);background:var(--purple-bg)}
.type-icon[data-kind="image"]{background:#f1eafa;color:#8453a6}.type-icon[data-kind="code"]{background:#e4f1fc;color:#38699f}.type-icon[data-kind="account"]{background:#f9edd7;color:#88591c}.type-icon[data-kind="subscription"]{background:#e2f0e6;color:#29724a}.type-icon[data-kind="other"]{background:#f0edf0;color:#65596e}
.head-text{min-width:0;flex:1}.eyebrow{font-size:12px;color:var(--muted);letter-spacing:.06em}.eyebrow span{color:#a29aa9;margin:0 5px}.sheet-head h2{font-size:19px;line-height:1.3;margin:3px 0 0;font-weight:700;letter-spacing:-.01em}
.sheet-scroll{flex:1;min-height:0;overflow:auto;overscroll-behavior:contain;scrollbar-gutter:stable;padding:25px 25px 32px 30px}
.sheet-foot{padding:15px 25px 15px 26px;border-top:1px solid var(--line);background:#fffefa}
.footer-row{display:flex;align-items:center;justify-content:space-between;gap:8px}.actions,.inline-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.foot-hint,.small{font-size:12px;color:var(--muted)}
button,a.icon-button{cursor:pointer}button:disabled{cursor:default;opacity:.5}.button,.icon-button,.subtle{display:inline-flex;align-items:center;justify-content:center;gap:6px;color:var(--ink);background:#fff;border:1px solid var(--line);border-radius:9px;white-space:nowrap;transition:background .13s,border-color .13s;text-decoration:none}
.button{padding:8px 12px;min-height:38px;font-weight:650;font-size:13px}.button:not(:disabled):hover,.icon-button:not(:disabled):hover,.subtle:not(:disabled):hover{background:#f3f0f8;border-color:#ddd7ea}
.icon-button{border-color:transparent;background:transparent;padding:7px;color:var(--muted)}.close-button{border-color:var(--line);background:#fff}
.button.primary{background:var(--purple);border-color:var(--purple);color:#fff;padding-inline:14px}.button.primary:not(:disabled):hover{background:var(--purple-dark);border-color:var(--purple-dark)}
.button.text-danger,.button.danger{color:var(--danger)}.button.danger{background:#fcede9;border-color:#f1c9cd}.button.danger:not(:disabled):hover{background:#fae0df;border-color:#e7a49f}
.button.pin-active{color:var(--purple-dark);background:var(--purple-bg);border-color:#e0d8fb}.subtle{font-size:12px;background:transparent;border-color:transparent;color:#565167;gap:4px;padding:4px 6px}
button:focus-visible,a:focus-visible,input:focus-visible,textarea:focus-visible,select:focus-visible,summary:focus-visible{outline:2px solid var(--purple);outline-offset:2px}
.entry-title{margin:0 0 8px;color:var(--ink);font-size:28px;line-height:1.25;font-weight:730;overflow-wrap:anywhere;letter-spacing:-.022em;white-space:pre-wrap}
.meta{display:flex;align-items:center;gap:7px;flex-wrap:wrap;color:var(--muted);font-size:12px}.dot{color:#ada5b5}.pin-meta{display:inline-flex;align-items:center;gap:4px;color:var(--purple-dark)}
.tag-set{display:flex;flex-wrap:wrap;gap:6px;margin:12px 0 0}.tag{display:inline-flex;align-items:center;gap:5px;max-width:100%;line-height:1.4;padding:3px 8px;color:#534984;background:#f0edf9;border:1px solid #e8e2f3;border-radius:7px;font-size:12px;overflow-wrap:anywhere}.tag button{display:grid;place-items:center;border:0;padding:1px;background:transparent;color:#625483;border-radius:3px}.tag button:hover{background:#ddd5ed}
.body-panel,.file-panel{margin:23px 0 0}.section-line{margin-bottom:7px;display:flex;justify-content:space-between;align-items:center;gap:9px;min-height:25px}.section-line h4,.field-label{display:flex;align-items:center;gap:7px;margin:0;font-size:13px;font-weight:720}.section-line h4 svg{color:var(--muted)}
.raw-text,.empty-body,.sealed{background:#f7f5fa;border:1px solid var(--line);border-radius:var(--radius);padding:16px 17px;margin:0}.raw-text{color:#232132;font:inherit;font-size:14px;line-height:1.68;white-space:pre-wrap;overflow-wrap:anywhere;tab-size:4;user-select:text}
.mono{font-family:ui-monospace,SFMono-Regular,Consolas,'Liberation Mono',monospace;font-size:13px}
.sealed{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}.sealed p{margin:0;display:flex;gap:6px;align-items:center;font-size:13px;color:var(--muted)}.sealed .button{color:var(--purple-dark);min-height:32px}
.file-grid,.pending-list{list-style:none;padding:0;margin:0}.file-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.file-grid li{border:1px solid var(--line);background:#fff;border-radius:var(--radius);overflow:hidden}.picture{display:block;position:relative;width:100%;height:130px;padding:0;border:0;overflow:hidden;background:#f4f1f8;text-align:center}.picture:focus-visible{outline-offset:-3px}.thumbnail-fallback{display:flex;align-items:center;justify-content:center;gap:6px;color:var(--purple-dark);font-size:13px}.picture img{display:block;width:100%;height:100%;object-fit:contain}.picture:hover{background:#ede8f7}.picture-label{position:absolute;right:6px;bottom:6px;padding:2px 6px;color:white;background:#2c2639dd;border-radius:4px;font-size:11px}
.file-row{display:flex;align-items:center;padding:9px 7px 9px 10px;gap:8px}.file-glyph{display:grid;place-items:center;flex:0 0 28px;height:32px;color:var(--purple-dark)}.file-info{flex:1;min-width:0}.file-info span,.file-info small{display:block}.file-info span{font-size:13px;font-weight:650;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.file-info small,.pending-list small{color:var(--muted);font-size:11px}.file-hash{border-top:1px solid var(--line);padding:5px 10px;font-size:11px;color:var(--muted);overflow-wrap:anywhere}.file-hash summary{cursor:pointer}.file-hash code{display:block;padding:4px 0;user-select:all}
.trash-banner,.message{display:flex;align-items:center;gap:8px;color:#88591c;background:#fbf0de;border-radius:8px;padding:8px 11px;margin:0 0 12px;font-size:13px}.message svg,.trash-banner svg{flex-shrink:0}.message.bad{color:#a02a42;background:#fcf0f0}.message.good{color:#276343;background:#edf5ed}.state{display:flex; flex-direction:column;align-items:center;justify-content:center;gap:10px;min-height:230px;text-align:center;color:var(--muted)}.state p{margin:0}.confirm-box{border:1px solid #efd0d3;border-radius:10px;background:#fbf2ef;padding:12px 14px}.confirm-box>div:first-child{color:var(--danger);display:flex;align-items:center;gap:7px}.confirm-box p{margin:4px 0 12px;font-size:13px;color:#5c4750}.confirm-box .actions{justify-content:flex-end}
.editor fieldset{display:grid;gap:14px;border:0;margin:0;padding:0;min-width:0}.editor>fieldset>.field-label{margin-bottom:-8px}.editor-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:12px;align-items:end}.editor-row .field-label{margin-bottom:6px}.select-wrap{display:flex;align-items:center;gap:7px;color:var(--purple-dark);position:relative}.select-wrap svg:first-child{position:absolute;left:11px;pointer-events:none}.select-wrap svg:last-child{position:absolute;right:10px;pointer-events:none;color:var(--muted)}
.editor input[type="text"],.editor textarea,.editor select{width:100%;min-width:0;border:1px solid var(--line);background:#fff;color:var(--ink);border-radius:9px;font:inherit;padding:9px 11px}.editor input::placeholder,.editor textarea::placeholder{color:#787484}.editor select{appearance:none;padding-inline:34px 27px;cursor:pointer}.editor textarea{min-height:158px;line-height:1.55;resize:vertical;display:block;max-height:60dvh;tab-size:4}.editor textarea.mono{font-family:ui-monospace,SFMono-Regular,Consolas,'Liberation Mono',monospace;font-size:13px}.editor .field-label{line-height:1.3}.editor label.pin-choice{border:1px solid var(--line);border-radius:9px;padding:8px 10px;display:flex;align-items:center;gap:6px;cursor:pointer;background:#fff;white-space:nowrap;font-size:13px}.pin-choice svg{color:var(--muted)}.pin-choice input{width:15px;height:15px;margin:0;accent-color:var(--purple)}
.field-hint{display:flex;justify-content:space-between;gap:6px;margin-top:6px;color:var(--muted);font-size:12px}.tag-field{display:flex;align-items:center;gap:7px;margin-top:6px}.editor .tag-set{margin-top:7px}.drop-zone{width:100%;display:flex;justify-content:center;align-items:center;gap:8px;padding:12px 8px;border:1px dashed #cfc7e3;border-radius:9px;background:#f9f6fd;color:var(--purple-dark);font-size:13px}.drop-zone:hover,.drop-zone.over{border-color:var(--purple);background:var(--purple-bg)}.muted{color:var(--muted)}.hidden{display:none}
.pending-list{margin-top:7px;display:flex;flex-direction:column;gap:5px}.pending-list li{display:flex;align-items:center;gap:8px;padding:4px 5px 4px 10px;border:1px solid var(--line);border-radius:8px;background:#fff;font-size:13px}.pending-list li>svg{color:var(--purple-dark);flex:none}.pending-list li>span{flex:1;overflow-wrap:anywhere;min-width:0}.pending-list small{display:block}
.record-meta{gap:8px;margin:0;flex-wrap:wrap}.history-button{min-height:34px;padding:5px 9px}.history-button svg,.history-list svg{color:var(--purple-dark)}
.history-toolbar{margin:0 0 14px;flex-wrap:wrap}.history-caption{margin:0 0 13px;white-space:pre-wrap;overflow-wrap:anywhere}.version-label{color:var(--purple-dark);background:var(--purple-bg);border-radius:7px;padding:4px 8px;font-size:12px;font-weight:650}
.history-list{list-style:none;padding:0;margin:0;display:grid;gap:8px}.history-list button{width:100%;display:flex;align-items:center;text-align:left;gap:9px;padding:10px 11px;color:var(--ink);background:#fff;border:1px solid var(--line);border-radius:9px}.history-list button:not(:disabled):hover{background:#f3f0f8}.history-list button>svg{flex:none}.history-summary{flex:1;min-width:0;display:grid;gap:3px}.history-row{display:flex;align-items:baseline;justify-content:space-between;gap:8px}.history-row>span:first-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.history-row time,.history-row .muted{flex:none;color:var(--muted);font-size:12px}.history-pages{display:flex;justify-content:center;align-items:center;gap:10px;margin-top:13px}.revision-hint{margin:0;font-size:12px}
.preview-toolbar{justify-content:space-between;flex-wrap:wrap}.preview-name{display:flex;align-items:baseline;gap:9px;flex-wrap:wrap;font-size:14px;font-weight:650;overflow-wrap:anywhere}.preview-name span{font-weight:400;white-space:nowrap}.preview-image{display:grid;place-items:center;min-height:110px;padding:8px;background:#f4f1f8;border:1px solid var(--line);border-radius:var(--radius)}.preview-image img{display:block;max-width:100%;max-height:65dvh;object-fit:contain}.preview-image p{padding:12px;text-align:center}
.spin{animation:spin .85s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}
@media(max-width:630px){.sheet{width:100vw}.sheet-head{padding:15px 17px}.sheet-scroll{padding:20px 16px 25px}.sheet-foot{padding:12px 16px calc(12px + env(safe-area-inset-bottom,0px))}.entry-title{font-size:24px}.editor input[type="text"],.editor textarea,.editor textarea.mono,.editor select{font-size:16px}.picture{height:115px}}
@media(max-width:385px){.wide,.foot-hint{display:none}.editor-row{gap:7px}.file-grid{grid-template-columns:1fr}.footer-row{justify-content:space-between}.footer-row>.actions:last-child{margin-left:auto}.trash-action{padding-inline:7px}.trash-action>span{font-size:12px}.sheet-foot{padding-inline:11px}.inline-actions{gap:3px}}
@media(prefers-reduced-motion:reduce){.sheet[open],.spin{animation:none}.button,.icon-button,.subtle{transition:none}}
</style>
