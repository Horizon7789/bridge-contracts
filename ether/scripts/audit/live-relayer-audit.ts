import { JsonRpcProvider, Interface, getAddress, id } from "ethers";

const RPC = process.env.WHITECHAIN_RPC_PROVIDER || "https://rpc.whitechain.io";
const ZERO = "0x0000000000000000000000000000000000000000";
const SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const bridge = new Interface([
  "function Mapper() view returns(address)",
  "function hasRole(bytes32,address) view returns(bool)",
  "function dailyLimits(bytes32,address) view returns(uint256)"
]);
const mapper = new Interface([
  "function mapCounter() view returns(uint256)",
  "function mapInfo(uint256) view returns(uint256,uint256,uint8,uint8,bytes32,bytes32,bool,bool,bool)"
]);
const role = id("RELAYER_ROLE");
const granted = id("RoleGranted(bytes32,address,address)");
const revoked = id("RoleRevoked(bytes32,address,address)");
const addr = (x:string) => getAddress("0x"+x.slice(-40));
const impl = (x:string) => { const a="0x"+x.slice(-40); return /^0x0{40}$/i.test(a)?null:getAddress(a); };

async function allRoleLogs(proxy:string) {
  // Blockscout's v2 address-log response exposes decoded event parameters,
  // not raw topics. Follow every cursor and reconstruct membership chronologically.
  const events:any[]=[];
  let params:any=null, pages=0;
  do {
    const u=new URL(`https://explorer.whitechain.io/api/v2/addresses/${proxy}/logs`);
    if(params) for(const [k,v] of Object.entries(params)) u.searchParams.set(k,String(v));
    const res=await fetch(u.toString());
    if(!res.ok) throw new Error(`logs ${proxy}: HTTP ${res.status}`);
    const data:any=await res.json();
    for(const item of data.items||[]) {
      const decoded=item.decoded;
      const eventName=decoded?.abi?.name || decoded?.method_call?.split("(")[0];
      if(eventName!=="RoleGranted" && eventName!=="RoleRevoked") continue;
      const values=decoded?.parameters||[];
      const roleValue=values.find((x:any)=>x.name==="role")?.value;
      const accountValue=values.find((x:any)=>x.name==="account")?.value;
      if(typeof roleValue!=="string" || roleValue.toLowerCase()!==role.toLowerCase() || typeof accountValue!=="string") continue;
      events.push({
        account:getAddress(accountValue.length===42?accountValue:"0x"+accountValue.slice(-40)),
        granted:eventName==="RoleGranted",
        block:Number(item.block_number),
        index:Number(item.index||0)
      });
    }
    params=data.next_page_params||null;
    pages++;
    if(pages>500) throw new Error(`log pagination exceeded 500 pages for ${proxy}`);
  } while(params);
  events.sort((a,b)=>a.block-b.block||a.index-b.index);
  const accounts=new Set<string>();
  for(const event of events) {
    if(event.granted) accounts.add(event.account);
    else accounts.delete(event.account);
  }
  return {
    accounts:[...accounts],
    eventCount:events.length,
    grantCount:events.filter(x=>x.granted).length,
    revokeCount:events.filter(x=>!x.granted).length,
    pages
  };
}

async function main() {
  const p = new JsonRpcProvider(RPC);
  const n=await p.getNetwork();
  if(n.chainId!==1875n) throw new Error("Wrong chain "+n.chainId);
  const addresses=new Set<string>([
    "0x75322502Aef193dab7b18ddD2033fd2450Ef965e",
    "0x95143719e1eE94Eb634Fffe74D5D1E67EE9ACa05",
    "0x154D0ec59bed242DabcFEC891dd82FBA4e045491"
  ]);
  for(const q of ["Bridge","ERC1967Proxy"]) {
    const r=await fetch("https://explorer.whitechain.io/api/v2/search?q="+encodeURIComponent(q));
    if(!r.ok) continue;
    const d:any=await r.json();
    for(const x of d.items||[]) if(x.is_smart_contract_address && x.address_hash) addresses.add(getAddress(x.address_hash));
  }
  const results:any[]=[];
  for(const proxy of addresses) {
    try {
      const slot=await p.getStorage(proxy,SLOT), implementation=impl(slot);
      if(!implementation) continue;
      const code=await p.getCode(proxy);
      if(code==="0x") continue;
      const [mapperAddress]=bridge.decodeFunctionResult("Mapper",await p.call({to:proxy,data:bridge.encodeFunctionData("Mapper")}));
      const mapperAddressC=getAddress(mapperAddress);
      const [count]=mapper.decodeFunctionResult("mapCounter",await p.call({to:mapperAddressC,data:mapper.encodeFunctionData("mapCounter")}));
      const maps:any[]=[];
      for(let i=1n;i<=count;i++){
        const raw=await p.call({to:mapperAddressC,data:mapper.encodeFunctionData("mapInfo",[i])});
        const words=(raw.length-2)/64;
        const v=words===9?mapper.decodeFunctionResult("mapInfo",raw):null;
        if(v && v[7]) maps.push({mapId:i.toString(),token:String(v[5]),originChainId:String(v[0]),targetChainId:String(v[1])});
      }
      const {accounts,eventCount,grantCount,revokeCount,pages}=await allRoleLogs(proxy);
      const active:any[]=[];
      for(const a of accounts){
        const [yes]=bridge.decodeFunctionResult("hasRole",await p.call({to:proxy,data:bridge.encodeFunctionData("hasRole",[role,a])}));
        if(!yes) continue;
        const limits:any[]=[];
        const tokenKeys=[{label:"native",key:"0x"+"0".repeat(64)},...maps.map(m=>({label:"map:"+m.mapId,key:m.token}))];
        for(const t of tokenKeys){
          const [lim]=bridge.decodeFunctionResult("dailyLimits",await p.call({to:proxy,data:bridge.encodeFunctionData("dailyLimits",[t.key,a])}));
          if(lim>0n) limits.push({token:t.label,tokenKey:t.key,limit:lim.toString()});
        }
        active.push({address:a,limits});
      }
      results.push({proxy,implementation,mapper:mapperAddressC,mapCounter:String(count),activeRelayers:active,roleEventCount:eventCount,roleGrantCount:grantCount,roleRevokeCount:revokeCount,roleEventPages:pages});
    } catch(e:any) { results.push({proxy,error:e.message}); }
  }
  console.log("LIVE_RELAYER_AUDIT "+JSON.stringify({chainId:"1875",results},null,2));
}
main().catch(e=>{console.error(e);process.exitCode=1;});
