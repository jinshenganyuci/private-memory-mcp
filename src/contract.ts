import { z } from 'zod'
export const kinds = ['note','image','code','account','subscription','other'] as const
export type Kind = (typeof kinds)[number]
export const MAX_FILE = 24 * 1024 * 1024
export const fileInput = z.strictObject({name:z.string().min(1).max(240), base64:z.string().min(4).max(4*Math.ceil(MAX_FILE/3))})
export const id = z.string().uuid(), version = z.number().int().positive()
export const draft = z.strictObject({
  title:z.string().max(250).refine(s=>s.trim().length>0), kind:z.enum(kinds), body:z.string().max(500000),
  tags:z.array(z.string().min(1).max(60)).max(20).default([]), pinned:z.boolean().default(false),
  files:z.array(z.union([z.strictObject({id}),fileInput])).max(12).default([])
})
export const query = z.strictObject({q:z.string().max(200).optional(),kind:z.enum(kinds).optional(),tag:z.string().max(60).optional(),pinned:z.boolean().optional(),trash:z.boolean().optional(),limit:z.number().int().min(1).max(100).optional(),offset:z.number().int().nonnegative().optional()})
export type Draft = z.output<typeof draft>
export type Query = z.output<typeof query>
export type Attachment = {id:string,name:string,mime:string,size:number,sha256:string}
export type Entry = Omit<Draft,'files'> & {id:string,version:number,createdAt:string,updatedAt:string,deletedAt:string|null,files:Attachment[]}
export type Summary = Omit<Entry,'body'> & {preview:string}
export type Result = {items:Summary[],total:number,counts:Record<Kind|'all'|'pinned'|'trash',number>,tags:{name:string,count:number}[]}
export class Problem extends Error { constructor(public status:number,message:string){super(message)} }
