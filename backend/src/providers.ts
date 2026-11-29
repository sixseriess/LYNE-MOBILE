export type ProviderName = "spotify" | "soundcloud" | "youtube" | "apple_music";
export type ImportKind = "track" | "playlist" | "album";
export type ImportedTrack = {
  providerId: string; title: string; artist: string; externalUrl: string;
  artwork?: string; durationMs?: number; embedUrl?: string; uploader?: string;
};
export type ResolvedImport = {
  provider: ProviderName; kind: ImportKind; providerId: string;
  title: string; subtitle: string; externalUrl: string; artwork?: string;
  embedUrl?: string; uploader?: string; tracks: ImportedTrack[];
};
export interface ProviderEnv {
  SPOTIFY_CLIENT_ID?: string; SPOTIFY_CLIENT_SECRET?: string;
  SOUNDCLOUD_CLIENT_ID?: string; SOUNDCLOUD_CLIENT_SECRET?: string;
  YOUTUBE_API_KEY?: string; APPLE_MUSIC_DEVELOPER_TOKEN?: string;
}
const timeout = (ms = 12000) => AbortSignal.timeout(ms);
async function providerJson(url: string, init: RequestInit = {}) {
  const response = await fetch(url, { ...init, signal: init.signal || timeout() });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`Provider request failed (${response.status})${detail ? ": " + detail.slice(0,160) : ""}`);
  }
  return response.json() as Promise<any>;
}
function clean(value: unknown, limit = 180) { return typeof value === "string" ? value.trim().slice(0,limit) : ""; }
function firstImage(images: any): string | undefined {
  const item = Array.isArray(images) ? images[0] : images;
  const url = typeof item === "string" ? item : item?.url;
  return typeof url === "string" && /^https:\/\//i.test(url) ? url : undefined;
}
function safeExternalUrl(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:") throw new Error("Only HTTPS music links are supported.");
  return url.toString();
}
function spotifyParts(url: URL) {
  const match = url.pathname.match(/^\/(track|playlist|album|artist)\/([a-zA-Z0-9]+)\/?$/);
  if (!match) throw new Error("That Spotify link type isn't supported.");
  return { kind: match[1] as string, id: match[2] };
}
async function spotifyToken(env: ProviderEnv) {
  if (!env.SPOTIFY_CLIENT_ID || !env.SPOTIFY_CLIENT_SECRET) throw new Error("Spotify API credentials are not configured.");
  const basic = btoa(env.SPOTIFY_CLIENT_ID + ":" + env.SPOTIFY_CLIENT_SECRET);
  const form = new URLSearchParams({ grant_type: "client_credentials" });
  const token = await providerJson("https://accounts.spotify.com/api/token", { method:"POST", headers:{ Authorization:"Basic "+basic, "Content-Type":"application/x-www-form-urlencoded" }, body:form });
  if (!token.access_token) throw new Error("Spotify didn't provide an API token.");
  return token.access_token as string;
}
function findSpotifyEmbedEntity(value:any,depth=0):any{
  if(!value||typeof value!=="object"||depth>18)return null;
  if(!Array.isArray(value)&&Array.isArray(value.trackList)&&(typeof value.title==="string"||typeof value.name==="string"))return value;
  const entries=Array.isArray(value)?value:Object.values(value);
  for(const child of entries){const found=findSpotifyEmbedEntity(child,depth+1);if(found)return found;}
  return null;
}
async function spotifyEmbedImport(url:URL):Promise<ResolvedImport>{
  const {kind,id}=spotifyParts(url);
  if(kind==="artist")throw new Error("Paste a Spotify song, album or playlist link.");
  const html=await (await fetch("https://open.spotify.com/embed/"+kind+"/"+encodeURIComponent(id),{headers:{accept:"text/html"}})).text();
  const scripts=[...html.matchAll(/<script[^>]*id="(?:__NEXT_DATA__|initial-state|session)"[^>]*>([\s\S]*?)<\/script>/gi)];
  let entity:any=null;
  for(const script of scripts){try{entity=findSpotifyEmbedEntity(JSON.parse(script[1]));if(entity)break;}catch{}}
  if(!entity)throw new Error("Spotify returned the item details but not its track list. Try again in a moment.");
  const splitArtists=(raw:any)=>String(raw||"").split(/,[\s\u00a0]+/).map((x:string)=>x.trim()).filter(Boolean);
  const title=clean(entity.title||entity.name)||"Spotify item";
  const subtitle=clean(entity.subtitle)||"Spotify";
  const tracks:ImportedTrack[]=(Array.isArray(entity.trackList)?entity.trackList:[]).map((item:any)=>{
    const uri=String(item?.uri||"");
    const artists=splitArtists(item?.subtitle);
    const cover=Array.isArray(item?.coverArt?.sources)?item.coverArt.sources[0]?.url:undefined;
    const trackTitle=clean(item?.title);
    const providerId=uri.split(":").pop()||String(item?.uid||"");
    if(!trackTitle||!providerId)return null;
    return {providerId,title:trackTitle,artist:artists.join(", ")||"Spotify Artist",externalUrl:"https://open.spotify.com/track/"+providerId,artwork:firstImage(cover),durationMs:Number(item?.duration)||undefined,embedUrl:"https://open.spotify.com/embed/track/"+providerId};
  }).filter(Boolean).slice(0,100) as ImportedTrack[];
  if(kind==="track"&&!tracks.length){
    const artists=splitArtists(entity.subtitle);
    tracks.push({providerId:id,title,artist:artists.join(", ")||subtitle,externalUrl:url.toString(),embedUrl:"https://open.spotify.com/embed/track/"+id});
  }
  const cover=Array.isArray(entity.coverArt?.sources)?entity.coverArt.sources[0]?.url:undefined;
  return {provider:"spotify",kind:kind as ImportKind,providerId:id,title,subtitle,externalUrl:url.toString(),artwork:firstImage(cover),embedUrl:"https://open.spotify.com/embed/"+kind+"/"+id,tracks};
}
async function spotifyOembedImport(url:URL):Promise<ResolvedImport>{
  const {kind,id}=spotifyParts(url);
  if(kind==="artist")throw new Error("Paste a Spotify song, album or playlist link. Artist-only imports aren't library items yet.");
  const data=await providerJson("https://open.spotify.com/oembed?url="+encodeURIComponent(url.toString()));
  const title=clean(data.title)||"Spotify item";
  const artwork=firstImage(data.thumbnail_url);
  const embedUrl=`https://open.spotify.com/embed/${kind}/${id}`;
  const track:ImportedTrack={providerId:id,title,artist:"Spotify",externalUrl:url.toString(),artwork,embedUrl};
  return {provider:"spotify",kind:kind as ImportKind,providerId:id,title,subtitle:"Spotify",externalUrl:url.toString(),artwork,embedUrl,tracks:kind==="track"?[track]:[]};
}
async function spotifyImport(url: URL, env: ProviderEnv): Promise<ResolvedImport> {
  const { kind, id } = spotifyParts(url);
  if (kind === "artist") throw new Error("Paste a Spotify song, album or playlist link. Artist-only imports aren't library items yet.");
  if (!env.SPOTIFY_CLIENT_ID || !env.SPOTIFY_CLIENT_SECRET) {
    // A single track has a dedicated oEmbed response; do not depend on Spotify's
    // private/unstable embed-page trackList payload for one song.
    return kind === "track" ? spotifyOembedImport(url) : spotifyEmbedImport(url);
  }
  const token = await spotifyToken(env);
  const data = await providerJson(`https://api.spotify.com/v1/${kind}s/${id}?market=CA`, { headers:{ Authorization:"Bearer "+token } });
  const externalUrl = data.external_urls?.spotify || url.toString();
  const trackFrom = (item: any): ImportedTrack | null => {
    const t = item?.track || item;
    if (!t?.id || !t?.name) return null;
    const artists = (t.artists||[]).map((a:any)=>a.name).filter(Boolean).join(", ");
    return { providerId:t.id,title:clean(t.name),artist:clean(artists,180),externalUrl:t.external_urls?.spotify || `https://open.spotify.com/track/${t.id}`,artwork:firstImage(t.album?.images),durationMs:Number(t.duration_ms)||undefined,embedUrl:`https://open.spotify.com/embed/track/${t.id}` };
  };
  let tracks: ImportedTrack[] = [];
  if(kind==="track"){const one=trackFrom(data);if(one)tracks=[one];}
  else {
    const items=kind==="album"?(data.tracks?.items||[]):(data.tracks?.items||[]);
    tracks=items.map(trackFrom).filter(Boolean).slice(0,100) as ImportedTrack[];
  }
  return { provider:"spotify",kind:kind as ImportKind,providerId:id,title:clean(data.name)||"Untitled",subtitle:kind==="track"?(tracks[0]?.artist||"Spotify"):(kind==="album"?(data.artists||[]).map((a:any)=>a.name).join(", "):clean(data.owner?.display_name)||"Spotify playlist"),externalUrl,artwork:firstImage(kind==="track"?data.album?.images:data.images),embedUrl:`https://open.spotify.com/embed/${kind}/${id}`,tracks };
}

let cachedSoundCloudAccessToken="";
let soundCloudAccessTokenExpiresAt=0;
let soundCloudTokenRequest:Promise<string>|null=null;

async function getSoundCloudAccessToken(env:ProviderEnv):Promise<string>{
  if(cachedSoundCloudAccessToken&&soundCloudAccessTokenExpiresAt>Date.now()+60_000)return cachedSoundCloudAccessToken;
  if(soundCloudTokenRequest)return soundCloudTokenRequest;
  if(!env.SOUNDCLOUD_CLIENT_ID||!env.SOUNDCLOUD_CLIENT_SECRET)throw new Error("SoundCloud API credentials are not configured. Add SOUNDCLOUD_CLIENT_ID and SOUNDCLOUD_CLIENT_SECRET as LYNE Worker secrets.");
  soundCloudTokenRequest=(async()=>{
    const basic=btoa(env.SOUNDCLOUD_CLIENT_ID+":"+env.SOUNDCLOUD_CLIENT_SECRET);
    const form=new URLSearchParams({grant_type:"client_credentials"});
    const data=await providerJson("https://secure.soundcloud.com/oauth/token",{
      method:"POST",
      headers:{Authorization:"Basic "+basic,"Content-Type":"application/x-www-form-urlencoded",Accept:"application/json"},
      body:form
    });
    if(!data.access_token)throw new Error("SoundCloud did not provide an API access token.");
    cachedSoundCloudAccessToken=String(data.access_token);
    soundCloudAccessTokenExpiresAt=Date.now()+Math.max(60,Number(data.expires_in)||3600)*1000;
    return cachedSoundCloudAccessToken;
  })().finally(()=>{soundCloudTokenRequest=null;});
  return soundCloudTokenRequest;
}

async function soundCloudApiJson(path:string,env:ProviderEnv):Promise<any>{
  const token=await getSoundCloudAccessToken(env);
  const url=new URL(path,"https://api.soundcloud.com");
  const response=await fetch(url.toString(),{
    headers:{Authorization:"OAuth "+token,Accept:"application/json; charset=utf-8"},
    signal:timeout()
  });
  if(!response.ok){
    const detail=await response.text().catch(()=>"");
    throw new Error("SoundCloud API request failed ("+response.status+")"+(detail?": "+detail.slice(0,160):""));
  }
  return response.json();
}

async function soundcloudOembedImport(url:URL):Promise<ResolvedImport>{
  const data=await providerJson("https://soundcloud.com/oembed?format=json&url="+encodeURIComponent(url.toString()));
  const playlist=/\/sets\//i.test(url.pathname);
  const kind:ImportKind=playlist?"playlist":"track";
  const title=clean(data.title)||"SoundCloud item";
  const artwork=firstImage(data.thumbnail_url);
  const embedUrl="https://w.soundcloud.com/player/?url="+encodeURIComponent(url.toString())+"&auto_play=false";
  const by=title.match(/^(.*?)\s+by\s+(.+)$/i);
  const track:ImportedTrack={providerId:url.pathname.replace(/^\/+|\/+$/g,""),title:by?.[1]||title,artist:by?.[2]||"SoundCloud",externalUrl:url.toString(),artwork,embedUrl};
  return {provider:"soundcloud",kind,providerId:track.providerId,title,subtitle:by?.[2]||"SoundCloud",externalUrl:url.toString(),artwork,embedUrl,tracks:kind==="track"?[track]:[]};
}
async function soundcloudImport(url:URL,env:ProviderEnv):Promise<ResolvedImport>{
  const data=await soundCloudApiJson("/resolve?url="+encodeURIComponent(url.toString()),env);
  const kind=(data.kind==="playlist"||data.kind==="system-playlist"||Array.isArray(data.tracks))?"playlist":"track";
  const rawTracks=kind==="track"?[data]:(Array.isArray(data.tracks)?data.tracks:[]);
  const tracks:ImportedTrack[]=rawTracks.filter((track:any)=>track?.id||track?.urn).slice(0,100).map((track:any)=>({
    providerId:String(track.id??track.urn),
    title:clean(track.title),
    artist:clean(track.metadata_artist||track.user?.username||track.publisher_metadata?.artist),
    uploader:clean(track.user?.username||track.user?.permalink),
    externalUrl:track.permalink_url||url.toString(),
    artwork:firstImage(track.artwork_url||data.artwork_url),
    durationMs:Number(track.duration)||undefined,
    embedUrl:"https://w.soundcloud.com/player/?url="+encodeURIComponent(track.permalink_url||url.toString())
  }));
  const trackId=String(data.id??data.urn??"");
  if(!trackId)throw new Error("SoundCloud didn't return a stable track or playlist identifier.");
  return {
    provider:"soundcloud",
    kind,
    providerId:trackId,
    title:clean(data.title)||"SoundCloud item",
    subtitle:clean(data.metadata_artist||data.user?.username||data.description)||"SoundCloud",
    uploader:clean(data.user?.username||data.user?.permalink),
    externalUrl:data.permalink_url||url.toString(),
    artwork:firstImage(data.artwork_url),
    embedUrl:"https://w.soundcloud.com/player/?url="+encodeURIComponent(data.permalink_url||url.toString()),
    tracks
  };
}

function youtubeIdFromUrl(url: URL) {
  if(url.hostname==="youtu.be") return url.pathname.slice(1);
  if(url.searchParams.get("v")) return url.searchParams.get("v")!;
  const match=url.pathname.match(/\/(?:shorts|embed|live)\/([^/?]+)/);
  return match?.[1]||"";
}
function extractEmbeddedJson(html:string,marker:string):any|null{
  const markerAt=html.indexOf(marker);
  if(markerAt<0)return null;
  const start=html.indexOf("{",markerAt);
  if(start<0)return null;
  let depth=0,inString=false,escaped=false;
  for(let index=start;index<html.length;index++){
    const char=html[index];
    if(inString){
      if(escaped)escaped=false;
      else if(char==="\\")escaped=true;
      else if(char==='"')inString=false;
      continue;
    }
    if(char==='"')inString=true;
    else if(char==="{")depth++;
    else if(char==="}"&&--depth===0){try{return JSON.parse(html.slice(start,index+1));}catch{return null;}}
  }
  return null;
}
function findYoutubePlaylistRenderer(value:any,depth=0):any{
  if(!value||typeof value!=="object"||depth>22)return null;
  if(!Array.isArray(value)&&Array.isArray(value.contents)&&value.contents.some((item:any)=>item?.playlistVideoRenderer))return value;
  const entries=Array.isArray(value)?value:Object.values(value);
  for(const child of entries){const found=findYoutubePlaylistRenderer(child,depth+1);if(found)return found;}
  return null;
}
async function youtubePlaylistHtmlImport(url:URL,playlistId:string):Promise<ResolvedImport>{
  const response=await fetch("https://www.youtube.com/playlist?list="+encodeURIComponent(playlistId),{headers:{accept:"text/html"}});
  if(!response.ok)throw new Error("YouTube playlist page could not be loaded.");
  const html=await response.text();
  const data=extractEmbeddedJson(html,"ytInitialData")||extractEmbeddedJson(html,'window["ytInitialData"]');
  if(!data)throw new Error("YouTube did not provide a public playlist track list.");
  const renderer=findYoutubePlaylistRenderer(data);
  const tracks:ImportedTrack[]=(renderer?.contents||[]).map((entry:any)=>{
    const video=entry?.playlistVideoRenderer;
    const videoId=String(video?.videoId||"");
    const title=clean(video?.title?.runs?.map((x:any)=>x.text).join("")||video?.title?.simpleText);
    const artist=clean(video?.shortBylineText?.runs?.map((x:any)=>x.text).join("")||video?.videoOwnerRenderer?.title?.runs?.map((x:any)=>x.text).join(""));
    const thumbs=video?.thumbnail?.thumbnails;
    if(!/^[a-zA-Z0-9_-]{11}$/.test(videoId)||!title)return null;
    return {providerId:videoId,title,artist:artist||"YouTube",externalUrl:"https://www.youtube.com/watch?v="+videoId,artwork:firstImage(thumbs?.slice(-1)[0]?.url),embedUrl:"https://www.youtube-nocookie.com/embed/"+videoId};
  }).filter(Boolean).slice(0,100) as ImportedTrack[];
  if(!tracks.length)throw new Error("No public tracks were found in that YouTube playlist.");
  const title=clean(data?.metadata?.playlistMetadataRenderer?.title||data?.microformat?.playerMicroformatRenderer?.title?.simpleText)||"YouTube playlist";
  return {provider:"youtube",kind:"playlist",providerId:playlistId,title,subtitle:"YouTube",externalUrl:url.toString(),tracks};
}
async function youtubeOembedImport(url:URL):Promise<ResolvedImport>{
  const playlistId=url.searchParams.get("list");
  const videoId=youtubeIdFromUrl(url);
  if(playlistId)return youtubePlaylistHtmlImport(url,playlistId);
  if(!videoId)throw new Error("Paste a YouTube video link. YouTube playlist track lists require the official Data API key.");
  const data=await providerJson("https://www.youtube.com/oembed?format=json&url="+encodeURIComponent(url.toString()));
  const title=clean(data.title)||"YouTube video";
  const artist=clean(data.author_name)||"YouTube";
  const artwork=firstImage(data.thumbnail_url);
  const externalUrl="https://www.youtube.com/watch?v="+videoId;
  const embedUrl="https://www.youtube-nocookie.com/embed/"+videoId;
  const track:ImportedTrack={providerId:videoId,title,artist,externalUrl,artwork,embedUrl};
  return {provider:"youtube",kind:"track",providerId:videoId,title,subtitle:artist,externalUrl,artwork,embedUrl,tracks:[track]};
}
async function youtubeImport(url: URL, env: ProviderEnv): Promise<ResolvedImport> {
  if(!env.YOUTUBE_API_KEY)return youtubeOembedImport(url);
  const playlistId=url.searchParams.get("list");
  const videoId=youtubeIdFromUrl(url);
  const apiBase="https://www.googleapis.com/youtube/v3/";
  const get=async(path:string,params:Record<string,string>)=>{const q=new URLSearchParams({...params,key:env.YOUTUBE_API_KEY!});return providerJson(apiBase+path+"?"+q.toString());};
  if(playlistId){
    const playlist=await get("playlists",{part:"snippet,contentDetails",id:playlistId});
    const p=playlist.items?.[0];if(!p)throw new Error("YouTube playlist wasn't found or isn't public.");
    const page=await get("playlistItems",{part:"snippet,contentDetails",playlistId,maxResults:"50"});
    const items=(page.items||[]).filter((i:any)=>i.snippet?.resourceId?.videoId);
    const ids=items.map((i:any)=>i.snippet.resourceId.videoId);
    const details=ids.length?await get("videos",{part:"snippet,contentDetails",id:ids.join(",")}):{items:[]};
    const detailMap=new Map((details.items||[]).map((v:any)=>[v.id,v]));
    const tracks:ImportedTrack[]=items.map((i:any)=>{const id=i.snippet.resourceId.videoId;const v:any=detailMap.get(id);return {providerId:id,title:clean(v?.snippet?.title||i.snippet.title),artist:clean(v?.snippet?.channelTitle||i.snippet.videoOwnerChannelTitle),externalUrl:"https://www.youtube.com/watch?v="+id,artwork:firstImage(v?.snippet?.thumbnails||i.snippet.thumbnails),embedUrl:"https://www.youtube-nocookie.com/embed/"+id};});
    return {provider:"youtube",kind:"playlist",providerId:playlistId,title:clean(p.snippet?.title)||"YouTube playlist",subtitle:clean(p.snippet?.channelTitle)||"YouTube",externalUrl:url.toString(),artwork:firstImage(p.snippet?.thumbnails),embedUrl:"https://www.youtube.com/embed/videoseries?list="+encodeURIComponent(playlistId),tracks};
  }
  if(!videoId)throw new Error("Paste a YouTube song/video or playlist link.");
  const result=await get("videos",{part:"snippet,contentDetails",id:videoId});
  const v=result.items?.[0];if(!v)throw new Error("YouTube video wasn't found or is unavailable.");
  const track:ImportedTrack={providerId:videoId,title:clean(v.snippet?.title),artist:clean(v.snippet?.channelTitle),externalUrl:"https://www.youtube.com/watch?v="+videoId,artwork:firstImage(v.snippet?.thumbnails),embedUrl:"https://www.youtube-nocookie.com/embed/"+videoId};
  return {provider:"youtube",kind:"track",providerId:videoId,title:track.title,subtitle:track.artist,externalUrl:track.externalUrl,artwork:track.artwork,embedUrl:track.embedUrl,tracks:[track]};
}
function appleEmbedUrl(raw?:string):string|undefined{
  if(!raw)return undefined;
  try{const embed=new URL(raw);if(embed.protocol!=="https:"||embed.hostname!=="music.apple.com")return undefined;embed.hostname="embed.music.apple.com";return embed.toString();}
  catch{return undefined;}
}
function findApplePlaylist(value:any,depth=0):any{
  if(!value||typeof value!=="object"||depth>18)return null;
  if(!Array.isArray(value)){
    const type=value["@type"];
    if((type==="MusicPlaylist"||type==="Playlist"||Array.isArray(type)&&type.includes("MusicPlaylist"))&&Array.isArray(value.track))return value;
  }
  const children=Array.isArray(value)?value:Object.values(value);
  for(const child of children){const found=findApplePlaylist(child,depth+1);if(found)return found;}
  return null;
}
async function applePlaylistPageImport(url:URL,id:string,storefront:string):Promise<ResolvedImport>{
  const response=await fetch(url.toString(),{headers:{accept:"text/html"}});
  if(!response.ok)throw new Error("Apple Music playlist page could not be loaded.");
  const html=await response.text();
  const scripts=[...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  let playlist:any=null;
  for(const script of scripts){try{playlist=findApplePlaylist(JSON.parse(script[1]));if(playlist)break;}catch{}}
  if(!playlist)throw new Error("Apple Music did not expose this playlist's track list. Its developer-token API connection is still required for this playlist.");
  const tracks:ImportedTrack[]=(playlist.track||[]).map((item:any)=>{
    const name=clean(item?.name);
    const artist=clean(item?.byArtist?.name||item?.byArtist?.[0]?.name);
    const external=typeof item?.url==="string"?item.url:url.toString();
    const parsedId=external.match(/\/id(\d+)/)?.[1]||external.match(/\/(\d+)(?:\?|$)/)?.[1];
    if(!name||!parsedId)return null;
    return {providerId:parsedId,title:name,artist:artist||"Apple Music",externalUrl:safeExternalUrl(external),artwork:firstImage(item?.image)};
  }).filter(Boolean).slice(0,100) as ImportedTrack[];
  if(!tracks.length)throw new Error("No public tracks were found in that Apple Music playlist.");
  return {provider:"apple_music",kind:"playlist",providerId:id,title:clean(playlist.name)||"Apple Music playlist",subtitle:clean(playlist.creator?.name)||"Apple Music",externalUrl:url.toString(),artwork:firstImage(playlist.image),tracks};
}
async function appleItunesLookup(url:URL,id:string,kind:ImportKind,storefront:string):Promise<ResolvedImport>{
  if(kind==="playlist")return applePlaylistPageImport(url,id,storefront);
  const query=new URLSearchParams({id,country:storefront});
  if(kind==="album")query.set("entity","song");
  const data=await providerJson("https://itunes.apple.com/lookup?"+query.toString());
  const results=Array.isArray(data.results)?data.results:[];
  const songResults=results.filter((item:any)=>item.wrapperType==="track"&&item.kind==="song");
  const albumResult=results.find((item:any)=>item.wrapperType==="collection");
  if(kind==="track"&&!songResults.length)throw new Error("Apple couldn't find that song through its public music catalogue.");
  if(kind==="album"&&!albumResult)throw new Error("Apple couldn't find that album through its public music catalogue.");
  const tracks:ImportedTrack[]=songResults.slice(0,100).map((item:any)=>({
    providerId:String(item.trackId),
    title:clean(item.trackName)||"Apple Music track",
    artist:clean(item.artistName)||"Apple Music",
    externalUrl:safeExternalUrl(item.trackViewUrl||url.toString()),
    artwork:firstImage(item.artworkUrl600||item.artworkUrl100),
    durationMs:Number(item.trackTimeMillis)||undefined,
    embedUrl:appleEmbedUrl(item.trackViewUrl),
  }));
  const main=kind==="track"?songResults[0]:albumResult;
  const title=clean(kind==="track"?main.trackName:main.collectionName)||"Apple Music item";
  const subtitle=clean(main.artistName)||"Apple Music";
  const externalUrl=safeExternalUrl((kind==="track"?main.trackViewUrl:main.collectionViewUrl)||url.toString());
  const artwork=firstImage(main.artworkUrl600||main.artworkUrl100);
  const embedUrl=appleEmbedUrl(externalUrl);
  return {provider:"apple_music",kind,providerId:id,title,subtitle,externalUrl,artwork,embedUrl,tracks:kind==="track"?tracks.slice(0,1):tracks};
}
async function appleImport(url: URL, env: ProviderEnv): Promise<ResolvedImport> {
  const match=url.pathname.match(/^\/([a-z]{2})\/(album|playlist|song)\/.*\/(\d+)\/?$/i);
  const songId=url.searchParams.get("i");
  const storefront=match?.[1]||"us";
  const kind:ImportKind=songId||match?.[2]==="song"?"track":match?.[2]==="playlist"?"playlist":"album";
  const id=songId||match?.[3];
  if(!id)throw new Error("Paste an Apple Music song, album or playlist link.");
  if(!env.APPLE_MUSIC_DEVELOPER_TOKEN)return appleItunesLookup(url,id,kind,storefront);
  const resource=kind==="track"?"songs":kind==="playlist"?"playlists":"albums";
  const data=await providerJson(`https://api.music.apple.com/v1/catalog/${storefront}/${resource}/${id}?include=tracks`,{headers:{Authorization:"Bearer "+env.APPLE_MUSIC_DEVELOPER_TOKEN}});
  const item=data.data?.[0];if(!item)throw new Error("Apple Music item wasn't found in that storefront.");
  const attrs=item.attributes||{};
  const rawTracks=kind==="track"?[item]:(item.relationships?.tracks?.data||[]);
  const tracks:ImportedTrack[]=rawTracks.slice(0,100).map((t:any)=>({providerId:t.id,title:clean(t.attributes?.name),artist:clean(t.attributes?.artistName),externalUrl:t.attributes?.url||url.toString(),artwork:t.attributes?.artwork?.url?.replace("{w}","600").replace("{h}","600"),durationMs:Number(t.attributes?.durationInMillis)||undefined,embedUrl:appleEmbedUrl(t.attributes?.url)}));
  return {provider:"apple_music",kind,providerId:id,title:clean(attrs.name)||"Apple Music item",subtitle:clean(attrs.artistName)||clean(attrs.curatorName)||"Apple Music",externalUrl:attrs.url||url.toString(),artwork:attrs.artwork?.url?.replace("{w}","600").replace("{h}","600"),embedUrl:appleEmbedUrl(attrs.url),tracks};
}

export type ProviderSearchTrack = {
  id: string;
  title: string;
  artist: string;
  source: "spotify" | "soundcloud" | "youtube" | "apple_music";
  providerId: string;
  externalUrl: string;
  artwork?: string;
  durationMs?: number;
  audioUrl?: string;
  audioMime?: string;
  uploader?: string;
  explicit?: boolean;
};

function providerArtwork(value: unknown): string | undefined {
  const url = firstImage(value);
  if (!url) return undefined;
  return url.replace("-large.", "-t500x500.").replace("100x100bb", "600x600bb");
}

/**
 * Search the provider catalogues using their public/official APIs.
 * YouTube is metadata-only; SoundCloud results are restricted to tracks the
 * API marks playable, and are routed through LYNE's existing stream resolver.
 */
export async function searchProviderTracks(query: string, env: ProviderEnv): Promise<ProviderSearchTrack[]> {
  const term = clean(query, 120);
  if (term.length < 2) return [];

  const searches: Promise<ProviderSearchTrack[]>[] = [];

  if (env.SOUNDCLOUD_CLIENT_ID && env.SOUNDCLOUD_CLIENT_SECRET) {
    searches.push((async () => {
      const params = new URLSearchParams({ q: term, limit: "12", access: "playable" });
      const data = await soundCloudApiJson("/tracks?" + params.toString(), env);
      const collection = Array.isArray(data) ? data : Array.isArray(data?.collection) ? data.collection : [];
      return collection.flatMap((track: any) => {
        const providerId = String(track?.id || "");
        const title = clean(track?.title);
        if (!/^\\d+$/.test(providerId) || !title || track?.access === "preview" || track?.access === "blocked" || track?.streamable === false) return [];
        const permalink = typeof track?.permalink_url === "string" && track.permalink_url.startsWith("https://")
          ? track.permalink_url : "";
        if (!permalink) return [];
        const artist = clean(track?.metadata_artist || track?.user?.username || track?.publisher_metadata?.artist) || "SoundCloud";
        return [{
          id: "soundcloud:" + providerId,
          title,
          artist,
          source: "soundcloud" as const,
          providerId,
          externalUrl: permalink,
          artwork: providerArtwork(track?.artwork_url),
          durationMs: Number(track?.duration) || undefined,
          audioUrl: "/v1/providers/soundcloud/stream/" + providerId,
          audioMime: "application/vnd.apple.mpegurl",
          uploader: clean(track?.user?.username || track?.user?.permalink) || artist
        }];
      }).slice(0, 12);
    })().catch((error) => {
      console.warn("SoundCloud catalogue search failed", error);
      return [];
    }));
  }

  if (env.SPOTIFY_CLIENT_ID && env.SPOTIFY_CLIENT_SECRET) {
    searches.push((async () => {
      const token = await spotifyToken(env);
      // Spotify reduced the Search API limit to 10 in February 2026.
      // Page three batches so LYNE can show a useful set of catalogue matches.
      const searchPage = async (offset: number) => {
        const params = new URLSearchParams({ q: term, type: "track", limit: "10", offset: String(offset), market: "CA" });
        return providerJson("https://api.spotify.com/v1/search?" + params.toString(), {
          headers: { Authorization: "Bearer " + token }
        });
      };
      const firstPage = await searchPage(0);
      const total = Number(firstPage?.tracks?.total || 0);
      const laterOffsets = [10, 20].filter(offset => offset < total);
      const laterPages = await Promise.all(laterOffsets.map(searchPage));
      const spotifyItems = [firstPage, ...laterPages].flatMap(page => page?.tracks?.items || []);
      return spotifyItems.flatMap((track: any) => {
        const providerId = clean(track?.id, 80);
        const title = clean(track?.name);
        if (!providerId || !title) return [];
        const artist = clean((track?.artists || []).map((item: any) => item?.name).filter(Boolean).join(", ")) || "Spotify";
        return [{
          id: "spotify:" + providerId,
          title,
          artist,
          source: "spotify" as const,
          providerId,
          externalUrl: "https://open.spotify.com/track/" + providerId,
          artwork: providerArtwork(track?.album?.images),
          durationMs: Number(track?.duration_ms) || undefined,
          explicit: Boolean(track?.explicit)
        }];
      }).slice(0, 30);
    })().catch((error) => {
      console.warn("Spotify catalogue search failed", error);
      return [];
    }));
  }

  // Apple’s public iTunes Search endpoint provides metadata without exposing audio.
  searches.push((async () => {
    const params = new URLSearchParams({ term, entity: "song", limit: "10", country: "CA" });
    const data = await providerJson("https://itunes.apple.com/search?" + params.toString());
    return (data?.results || []).flatMap((track: any) => {
      const providerId = String(track?.trackId || "");
      const title = clean(track?.trackName);
      if (!providerId || !title || !track?.trackViewUrl) return [];
      return [{
        id: "apple_music:" + providerId,
        title,
        artist: clean(track?.artistName) || "Apple Music",
        source: "apple_music" as const,
        providerId,
        externalUrl: String(track.trackViewUrl),
        artwork: providerArtwork(track?.artworkUrl100),
        durationMs: Number(track?.trackTimeMillis) || undefined,
        explicit: String(track?.trackExplicitness || "").toLowerCase() === "explicit"
      }];
    }).slice(0, 10);
  })().catch((error) => {
    console.warn("Apple Music catalogue search failed", error);
    return [];
  }));

  if (env.YOUTUBE_API_KEY) {
    searches.push((async () => {
      const params = new URLSearchParams({
        part: "snippet",
        type: "video",
        videoCategoryId: "10",
        maxResults: "10",
        q: term,
        key: env.YOUTUBE_API_KEY!
      });
      const data = await providerJson("https://www.googleapis.com/youtube/v3/search?" + params.toString());
      return (data?.items || []).flatMap((item: any) => {
        const providerId = clean(item?.id?.videoId, 32);
        const title = clean(item?.snippet?.title);
        if (!providerId || !title) return [];
        const thumbnails = item?.snippet?.thumbnails || {};
        const artwork = firstImage(thumbnails.maxres || thumbnails.high || thumbnails.medium || thumbnails.default);
        return [{
          id: "youtube:" + providerId,
          title,
          artist: clean(item?.snippet?.channelTitle) || "YouTube",
          source: "youtube" as const,
          providerId,
          externalUrl: "https://www.youtube.com/watch?v=" + providerId,
          artwork
        }];
      }).slice(0, 10);
    })().catch((error) => {
      console.warn("YouTube catalogue search failed", error);
      return [];
    }));
  }

  const groups = await Promise.all(searches);
  const seen = new Set<string>();
  return groups.flat().filter((track) => {
    const key = track.source + ":" + track.providerId;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 44);
}

export async function resolveMusicLink(raw: string, env: ProviderEnv): Promise<ResolvedImport> {
  let url:URL;
  try{url=new URL(raw.trim());}catch{throw new Error("Paste a valid music link.");}
  const externalUrl=safeExternalUrl(url.toString());
  const host=url.hostname.toLowerCase().replace(/^www\./,"");
  if(host==="spotify.link"){
    const redirected=await fetch(url.toString(),{redirect:"follow",signal:timeout()});
    const resolvedUrl=new URL(redirected.url);
    if(resolvedUrl.hostname.replace(/^www\./,"")!=="open.spotify.com")throw new Error("That Spotify short link didn't resolve to a supported Spotify item.");
    return spotifyImport(resolvedUrl,env);
  }
  if(host==="open.spotify.com")return spotifyImport(url,env);
  if(host==="soundcloud.com"||host==="m.soundcloud.com")return soundcloudImport(url,env);
  if(host==="youtu.be"||host==="youtube.com"||host==="music.youtube.com"||host==="www.youtube.com")return youtubeImport(url,env);
  if(host==="music.apple.com")return appleImport(url,env);
  throw new Error("Supported links: Spotify, SoundCloud, YouTube and Apple Music.");
}


export type SoundCloudPlaybackResult = {
  url:string; mimeType:string; durationMs?:number; expiresAt?:string;
  uploader:string; permalinkUrl:string; artworkUrl?:string;
};

export async function resolveSoundCloudPlayback(providerId:string,env:ProviderEnv):Promise<SoundCloudPlaybackResult>{
  if(!/^[a-zA-Z0-9_-]{1,80}$/.test(providerId))throw new Error("Invalid SoundCloud track ID.");
  const track=await soundCloudApiJson("/tracks/"+encodeURIComponent(providerId),env);
  const access=String(track?.access||"");
  if(access==="blocked"||track?.streamable===false)throw new Error("This SoundCloud track is blocked by the uploader or unavailable in this region.");
  if(access==="preview")throw new Error("SoundCloud only allows a preview of this track. LYNE will not play preview audio.");
  if(access&&access!=="playable")throw new Error("SoundCloud has not marked this track as fully playable.");
  if(!track?.id&&!track?.urn)throw new Error("SoundCloud track details were not found.");
  const streams=await soundCloudApiJson("/tracks/"+encodeURIComponent(providerId)+"/streams",env);
  const streamUrl=String(streams?.hls_aac_160_url||streams?.hls_mp3_128_url||"");
  if(!streamUrl)throw new Error("SoundCloud did not provide a full-length stream for this track.");
  const mediaUrl=new URL(streamUrl);
  if(mediaUrl.protocol!=="https:"||!/(^|\.)sndcdn\.com$/i.test(mediaUrl.hostname))throw new Error("SoundCloud returned an unexpected media URL.");
  const duration=Number(track.duration)||0;
  const expires=mediaUrl.searchParams.get("Expires")||mediaUrl.searchParams.get("expires");
  return {
    url:mediaUrl.toString(),
    mimeType:"application/vnd.apple.mpegurl",
    durationMs:duration||undefined,
    expiresAt:expires&&/^\d+$/.test(expires)?new Date(Number(expires)*1000).toISOString():undefined,
    uploader:clean(track.user?.username||track.user?.permalink),
    permalinkUrl:typeof track.permalink_url==="string"?track.permalink_url:"",
    artworkUrl:firstImage(track.artwork_url)
  };
}


