export default async function handler(req,res){
 if(req.method!=="GET")return res.status(405).json({ok:false,error:"Method not allowed"});
 const base=process.env.NEON_DATA_API_URL;
 const authBase=process.env.NEON_AUTH_URL||"https://ep-floral-hall-biupp3jz.neonauth.c-5.ap-southeast-1.aws.neon.tech/neondb/auth";
 if(!base)return res.status(503).json({ok:false,error:"Neon Data API URL is not configured"});
 try{
  const authResponse=await fetch(authBase+"/token/anonymous",{headers:{Origin:"https://mayuu-p.github.io",Accept:"application/json"},cache:"no-store"});
  const authData=await authResponse.json().catch(()=>null);
  const token=authData?.token||authData?.access_token||authData?.jwt;
  if(!authResponse.ok||!token)return res.status(503).json({ok:false,provider:"neon-auth-anonymous",status:authResponse.status,error:authData});
  const response=await fetch(base+"/restaurants?select=id,name&limit=1",{headers:{Accept:"application/json",Authorization:"Bearer "+token},cache:"no-store"});
  const body=await response.json().catch(()=>null);
  if(!response.ok)return res.status(503).json({ok:false,provider:"neon-data-api",status:response.status,error:body});
  return res.status(200).json({ok:true,provider:"neon-data-api",anonymousRead:true,restaurantRows:Array.isArray(body)?body.length:0});
 }catch(error){console.error("Neon Data API health check failed",error);return res.status(503).json({ok:false,provider:"neon-data-api",error:"Data API request failed"});}
}