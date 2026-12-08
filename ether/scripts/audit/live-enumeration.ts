import { JsonRpcProvider, Interface, getAddress } from "ethers";

const RPC = process.env.WHITECHAIN_RPC_PROVIDER || "https://rpc.whitechain.io";
const BRIDGE = getAddress("0x75322502Aef193dab7b18ddD2033fd2450Ef965e");
const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const bridgeAbi = new Interface(["function Mapper() view returns (address)"]);
const mapperAbi = new Interface([
  "function mapCounter() view returns (uint256)",
  "function mapInfo(uint256) view returns (uint256,uint256,uint8,uint8,bytes32,bytes32,bool,bool,bool)",
]);
const mapperAbiV2 = new Interface([
  "function mapCounter() view returns (uint256)",
  "function mapInfo(uint256) view returns (uint256,uint256,uint8,uint8,bytes32,bytes32,bool,bool)",
]);

function implementationAddress(slot: string): string | null {
  const raw = "0x" + slot.slice(-40);
  return /^0x0{40}$/i.test(raw) ? null : getAddress(raw);
}

async function main() {
  const provider = new JsonRpcProvider(RPC);
  const network = await provider.getNetwork();
  if (network.chainId !== 1875n) throw new Error(`Unexpected chain ID: ${network.chainId}`);

  const bridgeImplRaw = await provider.getStorage(BRIDGE, IMPLEMENTATION_SLOT);
  const mapperRaw = await provider.call({ to: BRIDGE, data: bridgeAbi.encodeFunctionData("Mapper") });
  const [mapperAddress] = bridgeAbi.decodeFunctionResult("Mapper", mapperRaw);
  const mapper = getAddress(mapperAddress);
  const mapperImplRaw = await provider.getStorage(mapper, IMPLEMENTATION_SLOT);
  const counterRaw = await provider.call({ to: mapper, data: mapperAbi.encodeFunctionData("mapCounter") });
  const [counter] = mapperAbi.decodeFunctionResult("mapCounter", counterRaw);

  console.log(JSON.stringify({
    chainId: network.chainId.toString(),
    bridgeProxy: BRIDGE,
    bridgeImplementation: implementationAddress(bridgeImplRaw),
    mapperProxy: mapper,
    mapperImplementation: implementationAddress(mapperImplRaw),
    mapCounter: counter.toString()
  }, null, 2));

  const maps: any[] = [];
  for (let i = 1n; i <= counter; i++) {
    const data = await provider.call({ to: mapper, data: mapperAbi.encodeFunctionData("mapInfo", [i]) });
    const words = (data.length - 2) / 64;
    let m: any;
    if (words === 9) {
      const v = mapperAbi.decodeFunctionResult("mapInfo", data);
      m = { originChainId:v[0], targetChainId:v[1], depositType:v[2], withdrawType:v[3], originTokenAddress:v[4], targetTokenAddress:v[5], useTransfer:v[6], isAllowed:v[7], isCoin:v[8] };
    } else if (words === 8) {
      const v = mapperAbiV2.decodeFunctionResult("mapInfo", data);
      m = { originChainId:v[0], targetChainId:v[1], depositType:v[2], withdrawType:v[3], originTokenAddress:v[4], targetTokenAddress:v[5], useTransfer:v[6], isAllowed:v[7], isCoin:null };
    } else {
      throw new Error(`Unexpected mapInfo return length for map ${i}: ${words} words`);
    }
    const row = {
      mapId:i.toString(),
      originChainId:m.originChainId.toString(),
      targetChainId:m.targetChainId.toString(),
      depositType:Number(m.depositType),
      withdrawType:Number(m.withdrawType),
      originTokenAddress:m.originTokenAddress,
      targetTokenAddress:m.targetTokenAddress,
      useTransfer:m.useTransfer,
      isAllowed:m.isAllowed,
      isCoin:m.isCoin,
      abiWords:words
    };
    maps.push(row);
    console.log("MAP " + JSON.stringify(row));
  }

  const active = maps.filter(m => m.isAllowed && m.withdrawType === 0 && m.depositType !== 0);
  const groups = new Map<string, any[]>();
  for (const m of active) {
    const key = [m.originChainId,m.targetChainId,m.targetTokenAddress].join(":");
    groups.set(key,[...(groups.get(key)||[]),m]);
  }
  const collisions = [...groups.values()].filter(group => group.some(m=>m.isCoin===true) && group.some(m=>m.isCoin===false));
  console.log("H2A_LIVE_COLLISIONS " + JSON.stringify(collisions));
  console.log("H2A_CHECK_LIMITATION " + (maps.some(m=>m.isCoin===null) ? "deployed Mapper ABI has no isCoin field; coin/token collision test cannot be inferred from this version's mapInfo" : "complete"));


  // Inspect explorer-indexed Bridge contracts and ERC1967 proxies for additional deployments.
  try {
    const candidateAddresses: string[] = [];
    for (const q of ["Bridge", "ERC1967Proxy"]) {
      const response = await fetch("https://explorer.whitechain.io/api/v2/search?q=" + encodeURIComponent(q));
      if (!response.ok) {
        console.log("H2B_PROXY_SEARCH_STATUS " + q + " " + response.status);
        continue;
      }
      const data: any = await response.json();
      for (const item of (data.items || [])) {
        if (item.type === "contract" && typeof item.address_hash === "string") {
          candidateAddresses.push(getAddress(item.address_hash));
        }
      }
    }

    const matches: any[] = [];
    const uniqueCandidates: string[] = Array.from(new Set<string>(candidateAddresses));
    for (const candidate of uniqueCandidates) {
      const slot = await provider.getStorage(candidate, IMPLEMENTATION_SLOT);
      const impl = implementationAddress(slot);
      if (!impl) continue;
      try {
        const mapperData = await provider.call({ to: candidate, data: bridgeAbi.encodeFunctionData("Mapper") });
        const [candidateMapper] = bridgeAbi.decodeFunctionResult("Mapper", mapperData);
        const cm = getAddress(String(candidateMapper));
        const code = await provider.getCode(cm);
        if (code === "0x") continue;
        const countData = await provider.call({ to: cm, data: mapperAbi.encodeFunctionData("mapCounter") });
        const [count] = mapperAbi.decodeFunctionResult("mapCounter", countData);
        matches.push({
          proxy: candidate,
          implementation: impl,
          mapper: cm,
          mapCounter: count.toString(),
          sameMapperAsPrimary: cm.toLowerCase() === mapper.toLowerCase(),
          sameImplementationAsPrimary: impl.toLowerCase() === implementationAddress(bridgeImplRaw)?.toLowerCase()
        });
      } catch {}
    }
    console.log("H2B_BRIDGE_PROXY_CANDIDATES " + JSON.stringify(matches));
  } catch (error:any) {
    console.log("H2B_PROXY_SEARCH_ERROR " + error.message);
  }

  for (const q of ["Bridge","ERC1967Proxy"]) {
    try {
      const response = await fetch("https://explorer.whitechain.io/api/v2/search?q="+encodeURIComponent(q));
      if (response.ok) {
        const data: any = await response.json();
        console.log("EXPLORER_SEARCH_"+q.replace(/[^A-Za-z]/g,"_")+" " + JSON.stringify(data.items || data));
      } else console.log("EXPLORER_SEARCH_STATUS "+q+" "+response.status);
    } catch (error:any) {
      console.log("EXPLORER_SEARCH_ERROR "+q+" "+error.message);
    }
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
