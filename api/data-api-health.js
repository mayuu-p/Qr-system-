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
  const headers={Accept:"application/json",Authorization:"Bearer "+token};
  const [restaurantResponse,menuResponse,tableResponse]=await Promise.all([
   fetch(base+"/restaurants?select=id,name&limit=1",{headers,cache:"no-store"}),
   fetch(base+"/menu_items?select=id&restaurant_id=eq.11111111-1111-4111-8111-111111111111&limit=1",{headers,cache:"no-store"}),
   fetch(base+"/restaurant_tables?select=id&restaurant_id=eq.11111111-1111-4111-8111-111111111111&limit=1",{headers,cache:"no-store"})
  ]);
  const [restaurants,menu,tables]=await Promise.all([restaurantResponse.json().catch(()=>null),menuResponse.json().catch(()=>null),tableResponse.json().catch(()=>null)]);
  if(!restaurantResponse.ok||!menuResponse.ok||!tableResponse.ok)return res.status(503).json({ok:false,provider:"neon-data-api",statuses:[restaurantResponse.status,menuResponse.status,tableResponse.status]});
  return res.status(200).json({ok:true,provider:"neon-data-api",anonymousRead:true,restaurantRows:restaurants.length,menuRows:menu.length,tableRows:tables.length});
 }catch(error){console.error("Neon Data API health check failed",error);return res.status(503).json({ok:false,provider:"neon-data-api",error:"Data API request failed"});}
}