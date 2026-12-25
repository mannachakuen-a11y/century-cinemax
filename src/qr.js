/* Minimal QR encoder: byte mode, ECC level L, versions 1–5 (single RS block), mask 0 */
function qrMatrix(text){
  const data=[...new TextEncoder().encode(text)];
  const CAP=[0,19,34,55,80,108],ECC=[0,7,10,15,20,26];
  let v=1;while(v<=5&&data.length+2>CAP[v])v++;if(v>5)throw new Error("QR text too long");
  const size=17+4*v,dc=CAP[v],ec=ECC[v];
  let bits=[];const put=(val,n)=>{for(let i=n-1;i>=0;i--)bits.push((val>>>i)&1)};
  put(4,4);put(data.length,8);data.forEach(b=>put(b,8));
  put(0,Math.min(4,dc*8-bits.length));while(bits.length%8)bits.push(0);
  const cw=[];for(let i=0;i<bits.length;i+=8){let b=0;for(let j=0;j<8;j++)b=(b<<1)|bits[i+j];cw.push(b)}
  for(let p=0;cw.length<dc;p++)cw.push(p%2?0x11:0xEC);
  const mul=(x,y)=>{let z=0;for(let i=7;i>=0;i--){z=(z<<1)^((z>>>7)*0x11d);z^=((y>>>i)&1)*x}return z};
  const div=new Array(ec).fill(0);div[ec-1]=1;let root=1;
  for(let i=0;i<ec;i++){for(let j=0;j<ec;j++){div[j]=mul(div[j],root);if(j+1<ec)div[j]^=div[j+1]}root=mul(root,2)}
  const rem=new Array(ec).fill(0);
  cw.forEach(b=>{const f=b^rem.shift();rem.push(0);for(let i=0;i<ec;i++)rem[i]^=mul(div[i],f)});
  const all=cw.concat(rem);
  const M=Array.from({length:size},()=>new Array(size).fill(0)),Fn=Array.from({length:size},()=>new Array(size).fill(false));
  const set=(x,y,d)=>{M[y][x]=d?1:0;Fn[y][x]=true};
  for(let i=0;i<size;i++){set(6,i,i%2===0);set(i,6,i%2===0)}
  const finder=(cx,cy)=>{for(let dy=-4;dy<=4;dy++)for(let dx=-4;dx<=4;dx++){const d=Math.max(Math.abs(dx),Math.abs(dy)),x=cx+dx,y=cy+dy;if(x>=0&&x<size&&y>=0&&y<size)set(x,y,d!==2&&d!==4)}};
  finder(3,3);finder(size-4,3);finder(3,size-4);
  if(v>1){const p=size-7;const al=(cx,cy)=>{for(let dy=-2;dy<=2;dy++)for(let dx=-2;dx<=2;dx++)set(cx+dx,cy+dy,Math.max(Math.abs(dx),Math.abs(dy))!==1)};al(p,p)}
  const fmt=()=>{const d=(1<<3)|0;let r=d;for(let i=0;i<10;i++)r=(r<<1)^((r>>>9)*0x537);const b=((d<<10)|r)^0x5412,g=i=>((b>>>i)&1)===1;
    for(let i=0;i<=5;i++)set(8,i,g(i));set(8,7,g(6));set(8,8,g(7));set(7,8,g(8));for(let i=9;i<15;i++)set(14-i,8,g(i));
    for(let i=0;i<8;i++)set(size-1-i,8,g(i));for(let i=8;i<15;i++)set(8,size-15+i,g(i));set(8,size-8,true)};
  fmt();
  let i=0;for(let right=size-1;right>=1;right-=2){if(right===6)right=5;for(let vert=0;vert<size;vert++)for(let j=0;j<2;j++){const x=right-j,up=((right+1)&2)===0,y=up?size-1-vert:vert;
    if(!Fn[y][x]&&i<all.length*8){M[y][x]=(all[i>>>3]>>>(7-(i&7)))&1;i++}}}
  for(let y=0;y<size;y++)for(let x=0;x<size;x++)if(!Fn[y][x]&&(x+y)%2===0)M[y][x]^=1;
  return M}
function qrSVG(text,fg="#0a0a0a",bg="#fff"){const M=qrMatrix(text),n=M.length,q=4;let d="";
  for(let y=0;y<n;y++)for(let x=0;x<n;x++)if(M[y][x])d+=`M${x+q},${y+q}h1v1h-1z`;
  return `<svg viewBox="0 0 ${n+2*q} ${n+2*q}" shape-rendering="crispEdges" aria-label="QR code"><rect width="100%" height="100%" fill="${bg}"/><path d="${d}" fill="${fg}"/></svg>`}
