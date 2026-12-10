import { neon } from "@neondatabase/serverless";
import { createRemoteJWKSet, jwtVerify } from "jose";
const DATABASE_URL=process.env.DATABASE_URL||"";
const JWKS_URL=process.env.NEON_AUTH_JWKS_URL||"";
const RESTAURANT_ID="11111111-1111-4111-8111-111111111111";
let sqlClient,jwks;
const sql=()=>sqlClient||(sqlClient=neon(DATABASE_URL));
const keys=()=>jwks||(jwks=createRemoteJWKSet(new URL(JWKS_URL)));
function json(res,status,data,origin){res.setHeader("Content-Type","application/json; charset=utf-8");res.setHeader("Cache-Control","no-store");if(origin==="https://mayuu-p.github.io"){res.setHeader("Access-Control-Allow-Origin",origin);res.setHeader("Vary","Origin");}return res.status(status).json(data);}
async function getUser(req){
 const token=String(req.headers.authorization||"").replace(/^Bearer\s+/i,"");if(!token)return null;
 try{const {payload}=await jwtVerify(token,keys());const id=String(payload.sub||"");if(!/^[0-9a-f-]{36}$/i.test(id))return null;const rows=await sql().query('SELECT id::text,email FROM neon_auth."user" WHERE id=$1::uuid LIMIT 1',[id]);return rows[0]||null;}catch{return null;}
}
export default async function handler(req,res){
 const origin=String(req.headers.origin||"");
 if(origin&&origin!=="https://mayuu-p.github.io")return json(res,403,{error:"Origin not allowed."},origin);
 if(req.method==="OPTIONS"){if(origin==="https://mayuu-p.github.io"){res.setHeader("Access-Control-Allow-Origin",origin);res.setHeader("Vary","Origin");}res.setHeader("Access-Control-Allow-Methods","POST, OPTIONS");res.setHeader("Access-Control-Allow-Headers","Authorization, Content-Type");res.setHeader("Access-Control-Max-Age","86400");return res.status(204).end();}
 if(req.method!=="POST")return json(res,405,{error:"Method not allowed."},origin);
 if(!DATABASE_URL||!JWKS_URL)return json(res,503,{error:"Neon is not configured."},origin);
 try{
  const user=await getUser(req);if(!user)return json(res,401,{error:"Sign in again."},origin);
  const owners=await sql().query("SELECT role,is_active FROM public.staff_members WHERE user_id=$1::uuid AND restaurant_id=$2::uuid LIMIT 1",[user.id,RESTAURANT_ID]);
  if(!owners.length||owners[0].role!=="owner"||owners[0].is_active!==true)return json(res,403,{error:"Only an active restaurant owner can manage staff."},origin);
  const body=req.body&&typeof req.body==="object"?req.body:{},action=String(body.action||"");
  if(action==="verify")return json(res,200,{ok:true,user:{id:user.id,email:user.email},role:"owner"},origin);
  if(action==="lookup"){
   const email=String(body.email||"").trim().toLowerCase();
   if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return json(res,400,{error:"Enter a valid staff email."},origin);
   if(email===String(user.email||"").toLowerCase())return json(res,400,{error:"The owner account cannot be added as staff."},origin);
   const found=await sql().query('SELECT id::text,name,email FROM neon_auth."user" WHERE lower(email)=lower($1) LIMIT 1',[email]);
   if(!found.length)return json(res,404,{error:"No existing account found for this email."},origin);
   return json(res,200,{user:found[0]},origin);
  }
  if(action==="list"){
   const staff=await sql().query('SELECT s.user_id::text,s.role,s.restaurant_id::text,s.is_active,s.display_name,s.title,u.email FROM public.staff_members s LEFT JOIN neon_auth."user" u ON u.id=s.user_id WHERE s.restaurant_id=$1::uuid ORDER BY s.role,s.display_name',[RESTAURANT_ID]);
   return json(res,200,{staff},origin);
  }
  if(action==="add"){
   const email=String(body.email||"").trim().toLowerCase(),display_name=String(body.display_name||"").trim(),password=String(body.password||""),role=String(body.role||"waiter"),title=["Mr","Ms","Mrs","Dr"].includes(body.title)?body.title:"Mr";
   if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return json(res,400,{error:"Enter a valid staff email."},origin);
   if(display_name.length<1||display_name.length>80)return json(res,400,{error:"Enter a staff name up to 80 characters."},origin);
   if(password.length<8||password.length>72)return json(res,400,{error:"Password must be 8–72 characters."},origin);
   if(!["waiter","kitchen"].includes(role))return json(res,400,{error:"Choose Waiter / Staff or Kitchen."},origin);
   if(email===String(user.email||"").toLowerCase())return json(res,400,{error:"The owner account cannot be added as staff."},origin);
   const prior=await sql().query('SELECT id::text FROM neon_auth."user" WHERE lower(email)=lower($1) LIMIT 1',[email]);
   if(prior.length)return json(res,409,{error:"This email already has a login. Use a new email address, or have that user sign in with their existing password."},origin);
   const authResponse=await fetch(JWKS_URL.replace("/.well-known/jwks.json","")+"/sign-up/email",{method:"POST",headers:{"Content-Type":"application/json","Origin":"https://mayuu-p.github.io"},body:JSON.stringify({name:display_name,email,password})});
   const authData=await authResponse.json().catch(()=>({}));
   if(!authResponse.ok)return json(res,authResponse.status===422?409:502,{error:authData.message||authData.error||"Neon Auth could not create this login."},origin);
   const uid=String(authData.user?.id||authData.data?.user?.id||"");
   if(!/^[0-9a-f-]{36}$/i.test(uid))return json(res,502,{error:"Neon Auth created no usable user ID. Check Neon Auth users before retrying."},origin);
   await sql().query("INSERT INTO public.staff_members(user_id,restaurant_id,role,is_active,display_name,title) VALUES($1::uuid,$2::uuid,$3,true,$4,$5) ON CONFLICT(user_id,restaurant_id) DO UPDATE SET role=excluded.role,is_active=true,display_name=excluded.display_name,title=excluded.title",[uid,RESTAURANT_ID,role,display_name,title]);
   return json(res,200,{ok:true,email,role,message:"Staff login created and restaurant access granted."},origin);
  }
  const userId=String(body.user_id||"");if(!/^[0-9a-f-]{36}$/i.test(userId))return json(res,400,{error:"Invalid staff account."},origin);
  const target=await sql().query("SELECT role FROM public.staff_members WHERE user_id=$1::uuid AND restaurant_id=$2::uuid LIMIT 1",[userId,RESTAURANT_ID]);
  if(!target.length)return json(res,404,{error:"Staff account not found."},origin);
  if(target[0].role==="owner"||userId===user.id)return json(res,403,{error:"Owner access is protected."},origin);
  if(action==="update_profile"){
   const displayName=String(body.display_name||"").trim(),title=["Mr","Ms","Mrs","Dr"].includes(body.title)?body.title:"Mr";
   if(!displayName||displayName.length>80)return json(res,400,{error:"Enter a staff name from 1 to 80 characters."},origin);
   const rows=await sql().query("UPDATE public.staff_members SET display_name=$1,title=$2 WHERE user_id=$3::uuid AND restaurant_id=$4::uuid AND role IN ('waiter','kitchen') RETURNING user_id::text,display_name,title",[displayName,title,userId,RESTAURANT_ID]);
   if(!rows.length)return json(res,404,{error:"Staff account not found."},origin);
   return json(res,200,{ok:true,staff:rows[0]},origin);
  }
  if(action==="toggle"){
   const active=body.active===true;await sql().query("UPDATE public.staff_members SET is_active=$1 WHERE user_id=$2::uuid AND restaurant_id=$3::uuid",[active,userId,RESTAURANT_ID]);return json(res,200,{ok:true,is_active:active},origin);
  }
  if(action==="remove"){
   await sql().query("DELETE FROM public.staff_members WHERE user_id=$1::uuid AND restaurant_id=$2::uuid",[userId,RESTAURANT_ID]);return json(res,200,{ok:true},origin);
  }
  return json(res,400,{error:"Unknown staff action."},origin);
 }catch(error){console.error("Neon staff manager error",error);return json(res,500,{error:"Staff management request failed."},origin);}
}