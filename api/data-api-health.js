export default async function handler(req,res){
 if(req.method!=="GET")return res.status(405).json({ok:false,error:"Method not allowed"});
 const base=process.env.NEON_DATA_API_URL;
 if(!base)return res.status(503).json({ok:false,error:"Neon Data API URL is not configured"});
 try{
  const response=await fetch(base+"/restaurants?select=id,name&limit=1",{headers:{Accept:"application/json"},cache:"no-store"});
  const body=await response.json().catch(()=>null);
  if(!response.ok)return res.status(503).json({ok:false,provider:"neon-data-api",status:response.status,error:body});
  return res.status(200).json({ok:true,provider:"neon-data-api",anonymousRead:true,restaurantRows:Array.isArray(body)?body.length:0});
 }catch(error){console.error("Neon Data API health check failed",error);return res.status(503).json({ok:false,provider:"neon-data-api",error:"Data API request failed"});}
}