import { enforced, json, makeSession, safeEqual, sessionCookie } from '../_lib/auth.js';
// Dedicated server-to-server owner session exchange. API-agent tokens cannot mint owner sessions.
export async function onRequest({request,env}) {
  if(request.method!=='POST')return json({success:false,error:'method not allowed'},405);
  const secret=env.JOM_OS_SSO_KEY;
  if(!secret||secret===env.JOM_API_TOKEN||!enforced(env)||!env.JOM_SESSION_SECRET||env.JOM_SESSION_SECRET===env.JOM_API_TOKEN)return json({success:false,error:'sso unavailable'},503);
  const header=request.headers.get('Authorization')||'';
  if(!header.startsWith('Bearer ')||!await safeEqual(header.slice(7),secret,secret))return json({success:false,error:'unauthorized'},401);
  return json({success:true},200,{'Set-Cookie':sessionCookie(await makeSession(env),request)});
}
