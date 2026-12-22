import { backup, DatabaseSync } from 'node:sqlite'
import { mkdirSync,readdirSync,renameSync,rmSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

// Only rotate snapshots created by the daily job. A manual export never displaces a daily backup.
export class Snapshots {
  private pending?:Promise<string>
  private timer?:NodeJS.Timeout
  constructor(private db:DatabaseSync,private dir:string) {mkdirSync(dir,{recursive:true,mode:0o700})}
  private async write(name:string){
    const temp=join(this.dir,'.'+randomUUID()+'.tmp')
    try {
      await backup(this.db,temp,{rate:256})
      const copy=new DatabaseSync(temp,{readOnly:true})
      try {if(copy.prepare('PRAGMA quick_check').get()?.quick_check!=='ok')throw new Error('备份检查失败')}
      finally {copy.close()}
      renameSync(temp,join(this.dir,name))
      return name
    } finally {rmSync(temp,{force:true})}
  }
  async take(daily=false):Promise<string>{
    while(this.pending)await this.pending
    const date=new Date().toISOString().slice(0,10)
    const name=daily?'daily-'+date+'.sqlite':'private-memory-'+date+'.sqlite'
    this.pending=this.write(name)
    try{return await this.pending} finally {this.pending=undefined}
  }
  start(){
    const check=async()=>{
      try {
        const names=readdirSync(this.dir).filter(n=>/^daily-\d{4}-\d\d-\d\d\.sqlite$/.test(n)).sort()
        if(names.includes('daily-'+new Date().toISOString().slice(0,10)+'.sqlite'))return
        await this.take(true)
        for(const n of names.slice(0,Math.max(0,names.length-6)))rmSync(join(this.dir,n))
      } catch {console.error('daily_backup_failed')}
    }
    void check()
    this.timer=setInterval(check,3600*1000).unref()
  }
  async close(){clearInterval(this.timer);await this.pending?.catch(()=>{})}
}
