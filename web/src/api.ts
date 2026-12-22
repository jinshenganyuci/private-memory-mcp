export async function api<T>(path:string,body?:unknown):Promise<T>{
  const response=await fetch(path,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
  const value=await response.json().catch(()=>null)
  if(response.status===401 && path!=='/api/login') window.dispatchEvent(new Event('locked'))
  if(!response.ok||!value) throw new Error(value?.error || '连接中断，请稍后重试')
  return value as T
}
