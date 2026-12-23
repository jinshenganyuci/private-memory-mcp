export async function api<T>(path:string,body?:unknown):Promise<T>{
  const response=await fetch(path,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
  const value=await response.json().catch(()=>null)
  if(response.status===401 && path!=='/api/login') window.dispatchEvent(new Event('locked'))
  if(!response.ok||!value) throw new Error(value?.error || '连接中断，请稍后重试')
  return value as T
}

export type ImageVariant = 'thumbnail'|'preview'|'original'
const safeImages = new Set(['image/png','image/jpeg','image/webp','image/gif'])
export const canPreview = (mime:string) => safeImages.has(mime)
export function attachmentUrl(entryId:string, fileId:string, variant:ImageVariant, version?:number, download=false) {
  const params=new URLSearchParams({variant})
  if (version!==undefined) params.set('version',String(version))
  if (download) params.set('download','1')
  return '/api/entries/'+entryId+'/files/'+fileId+'?'+params
}
