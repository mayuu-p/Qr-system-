import { neon } from "@neondatabase/serverless";
import { createRemoteJWKSet, jwtVerify } from "jose";

const DATABASE_URL=process.env.DATABASE_URL||"";
const JWKS_URL=process.env.NEON_AUTH_JWKS_URL||"";
const RESTAURANT_ID="11111111-1111-4111-8111-111111111111";
let sqlClient,jwks;
const sql=()=>sqlClient||(sqlClient=neon(DATABASE_URL));
const keys=()=>jwks||(jwks=createRemoteJWKSet(new URL(JWKS_URL)));
function send(res,status,data,origin){
 res.setHeader("Content-Type","application/json; charset=utf-8");
 res.setHeader("Cache-Control","no-store");
 if(origin==="https://mayuu-p.github.io"){res.setHeader("Access-Control-Allow-Origin",origin);res.setHeader("Vary","Origin");}
 return res.status(status).json(data);
}
async function authenticate(req){
 const token=String(req.headers.authorization||"").replace(/^Bearer\s+/i,"");
 if(!token)return null;
 try{
  const {payload}=await jwtVerify(token,keys());
  const id=String(payload.sub||"");
  if(!/^[0-9a-f-]{36}$/i.test(id))return null;
  const users=await sql().query('SELECT id::text,email FROM neon_auth."user" WHERE id=$1::uuid LIMIT 1',[id]);
  if(!users.length)return null;
  const owners=await sql().query("SELECT role,is_active FROM public.staff_members WHERE user_id=$1::uuid AND restaurant_id=$2::uuid LIMIT 1",[id,RESTAURANT_ID]);
  if(!owners.length||owners[0].role!=="owner"||owners[0].is_active!==true)return null;
  return users[0];
 }catch{return null;}
}
export default async function handler(req,res){
 const origin=String(req.headers.origin||"");
 if(origin&&origin!=="https://mayuu-p.github.io")return send(res,403,{error:"Origin not allowed."},origin);
 if(req.method==="OPTIONS"){
  if(origin==="https://mayuu-p.github.io"){res.setHeader("Access-Control-Allow-Origin",origin);res.setHeader("Vary","Origin");}
  res.setHeader("Access-Control-Allow-Methods","POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers","Authorization, Content-Type");
  res.setHeader("Access-Control-Max-Age","86400");
  return res.status(204).end();
 }
 if(req.method!=="POST")return send(res,405,{error:"Method not allowed."},origin);
 if(!DATABASE_URL||!JWKS_URL)return send(res,503,{error:"Neon is not configured."},origin);
 try{
  const user=await authenticate(req);
  if(!user)return send(res,403,{error:"Only the signed-in restaurant owner can change store settings. Sign in again."},origin);
  const body=req.body&&typeof req.body==="object"?req.body:{};
  const action=String(body.action||"");
  if(action==="get"){
   const rows=await sql().query("SELECT id::text,name,is_active,payment_methods,payment_upi_id,payment_payee_name,payment_url,payment_qr_url FROM public.restaurants WHERE id=$1::uuid LIMIT 1",[RESTAURANT_ID]);
   if(!rows.length)return send(res,404,{error:"Restaurant record not found."},origin);
   return send(res,200,{ok:true,restaurant:rows[0]},origin);
  }
  if(action==="profile"){
   const name=String(body.name||"").trim();
   if(name.length<2||name.length>80)return send(res,400,{error:"Restaurant name must be 2–80 characters."},origin);
   const rows=await sql().query("UPDATE public.restaurants SET name=$1 WHERE id=$2::uuid RETURNING id::text,name,is_active,payment_methods,payment_upi_id,payment_payee_name,payment_url,payment_qr_url",[name,RESTAURANT_ID]);
   if(!rows.length)return send(res,404,{error:"Restaurant record not found."},origin);
   return send(res,200,{ok:true,restaurant:rows[0]},origin);
  }
  if(action==="store"){
   if(typeof body.active!=="boolean")return send(res,400,{error:"Invalid website status."},origin);
   const rows=await sql().query("UPDATE public.restaurants SET is_active=$1 WHERE id=$2::uuid RETURNING id::text,name,is_active,payment_methods,payment_upi_id,payment_payee_name,payment_url,payment_qr_url",[body.active,RESTAURANT_ID]);
   if(!rows.length)return send(res,404,{error:"Restaurant record not found."},origin);
   return send(res,200,{ok:true,restaurant:rows[0]},origin);
  }
  if(action==="payments"){
   const methods=Array.isArray(body.methods)?body.methods:[];
   if(!methods.length||methods.some(x=>!["cash","upi","qr"].includes(x)))return send(res,400,{error:"Choose at least one valid payment method."},origin);
   const upi=body.upi?String(body.upi).trim():null;
   const payee=body.payee?String(body.payee).trim():null;
   const url=body.url?String(body.url).trim():null;
   const qr=body.qr?String(body.qr).trim():null;
   if(upi&&upi.length>120||payee&&payee.length>80||url&&url.length>1000||qr&&qr.length>1000)return send(res,400,{error:"One or more payment settings are too long."},origin);
   for(const value of [url,qr])if(value&&!/^(https:\/\/|upi:\/\/)/i.test(value))return send(res,400,{error:"Payment URLs must start with https:// or upi://."},origin);
   if((methods.includes("upi")||methods.includes("qr"))&&!upi&&!url&&!qr)return send(res,400,{error:"Add a UPI ID, payment URL or QR image for digital payments."},origin);
   const rows=await sql().query("UPDATE public.restaurants SET payment_methods=$1::jsonb,payment_upi_id=$2,payment_payee_name=$3,payment_url=$4,payment_qr_url=$5 WHERE id=$6::uuid RETURNING id::text,name,is_active,payment_methods,payment_upi_id,payment_payee_name,payment_url,payment_qr_url",[JSON.stringify(methods),upi,payee,url,qr,RESTAURANT_ID]);
   if(!rows.length)return send(res,404,{error:"Restaurant record not found."},origin);
   return send(res,200,{ok:true,restaurant:rows[0]},origin);
  }
  return send(res,400,{error:"Unknown settings action."},origin);
 }catch(error){
  console.error("Owner settings API error",error);
  return send(res,500,{error:"Neon could not save the restaurant settings."},origin);
 }
}
