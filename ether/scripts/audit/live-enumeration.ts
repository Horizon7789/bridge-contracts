import { JsonRpcProvider, Interface, getAddress, id, keccak256 } from "ethers";

const RPC = process.env.WHITECHAIN_RPC_PROVIDER || "https://rpc.whitechain.io";
const BRIDGE = getAddress("0x75322502Aef193dab7b18ddD2033fd2450Ef965e");
const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const bridgeAbi = new Interface([
  "function Mapper() view returns (address)",
  "function owner() view returns (address)",
  "function hasRole(bytes32,address) view returns (bool)"
]);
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

    const relayerRole = id("RELAYER_ROLE");
    const roleGrantedTopic = id("RoleGranted(bytes32,address,address)");
    const roleMembers = new Map<string, string[]>();
    for (const match of matches) {
      const accounts = new Set<string>();
      try {
        const logsResponse = await fetch(`https://explorer.whitechain.io/api/v2/addresses/${match.proxy}/logs`);
        if (logsResponse.ok) {
          const logsData: any = await logsResponse.json();
          console.log("H2B_ROLE_LOGS_META " + JSON.stringify({
            proxy: match.proxy,
            status: logsResponse.status,
            keys: Object.keys(logsData),
            itemCount: (logsData.items || []).length,
            firstItem: (logsData.items || [])[0] || null
          }));
          for (const item of (logsData.items || [])) {
            const topics: string[] = item.topics || item.raw_log?.topics || [];
            if (topics[0]?.toLowerCase() === roleGrantedTopic.toLowerCase() &&
                topics[1]?.toLowerCase() === relayerRole.toLowerCase() &&
                topics[2]) {
              accounts.add(getAddress("0x" + topics[2].slice(-40)));
            }
          }
        }
      } catch {}
      roleMembers.set(match.proxy.toLowerCase(), [...accounts]);
    }

    const sharedMapperPairs: any[] = [];
    for (let i = 0; i < matches.length; i++) {
      for (let j = i + 1; j < matches.length; j++) {
        if (matches[i].mapper.toLowerCase() !== matches[j].mapper.toLowerCase()) continue;
        const left = roleMembers.get(matches[i].proxy.toLowerCase()) || [];
        const right = roleMembers.get(matches[j].proxy.toLowerCase()) || [];
        const overlap = left.filter(a => right.some(b => b.toLowerCase() === a.toLowerCase()));
        sharedMapperPairs.push({
          proxyA: matches[i].proxy,
          proxyB: matches[j].proxy,
          sharedMapper: matches[i].mapper,
          relayerRoleMembersFoundA: left.length,
          relayerRoleMembersFoundB: right.length,
          commonRelayerAccounts: overlap
        });
      }
    }
    console.log("H2B_SHARED_MAPPER_PAIRS " + JSON.stringify(sharedMapperPairs));

    const sharedPairOwners = new Map<string, string | null>();
    for (const match of matches.filter(m => sharedMapperPairs.some(p => p.proxyA === m.proxy || p.proxyB === m.proxy))) {
      let owner: string | null = null;
      let zeroAddressHasRelayerRole: boolean | null = null;
      try {
        const ownerData = await provider.call({ to: match.proxy, data: bridgeAbi.encodeFunctionData("owner") });
        [owner] = bridgeAbi.decodeFunctionResult("owner", ownerData);
        const roleData = await provider.call({ to: match.proxy, data: bridgeAbi.encodeFunctionData("hasRole", [id("RELAYER_ROLE"), "0x0000000000000000000000000000000000000000"]) });
        [zeroAddressHasRelayerRole] = bridgeAbi.decodeFunctionResult("hasRole", roleData);
      } catch (error:any) {
        console.log("H2B_ACCESS_CONTROL_READ_ERROR " + match.proxy + " " + error.message);
      }
      sharedPairOwners.set(match.proxy.toLowerCase(), owner);
      console.log("H2B_PROXY_AUTH " + JSON.stringify({ proxy: match.proxy, owner, zeroAddressHasRelayerRole }));
      const implementationCode = await provider.getCode(match.implementation);
      let addressData: any = null;
      try {
        const addressResponse = await fetch(`https://explorer.whitechain.io/api/v2/addresses/${match.proxy}`);
        if (addressResponse.ok) addressData = await addressResponse.json();
      } catch {}
      console.log("H2B_PROXY_ACTIVITY " + JSON.stringify({
        proxy: match.proxy,
        implementation: match.implementation,
        implementationCodeHash: implementationCode === "0x" ? null : keccak256(implementationCode),
        explorerTxCount: addressData?.transactions_count ?? null,
        explorerCoinBalance: addressData?.coin_balance ?? null,
        creationTxHash: addressData?.creation_tx_hash ?? null
      }));
    }
    for (const pair of sharedMapperPairs) {
      const ownerA = sharedPairOwners.get(pair.proxyA.toLowerCase()) || null;
      const ownerB = sharedPairOwners.get(pair.proxyB.toLowerCase()) || null;
      console.log("H2B_OWNER_COMPARISON " + JSON.stringify({
        proxyA: pair.proxyA, proxyB: pair.proxyB,
        ownerA, ownerB,
        sameOwner: ownerA !== null && ownerB !== null && ownerA.toLowerCase() === ownerB.toLowerCase()
      }));
    }

    for (const match of matches.filter(m => sharedMapperPairs.some(p => p.proxyA === m.proxy || p.proxyB === m.proxy))) {
      try {
        const contractResponse = await fetch(`https://explorer.whitechain.io/api/v2/smart-contracts/${match.implementation}`);
        if (contractResponse.ok) {
          const contractData: any = await contractResponse.json();
          const source = typeof contractData.source_code === "string" ? contractData.source_code : "";
          console.log("H2B_IMPLEMENTATION_SOURCE " + JSON.stringify({
            implementation: match.implementation,
            name: contractData.name,
            compilerVersion: contractData.compiler_version,
            sourceLength: source.length,
            sourceHasValidateECDSA: source.includes("_validateECDSA"),
            sourceHasAddressThis: source.includes("address(this)"),
            sourceHasBlockChainId: source.includes("block.chainid"),
            validateECDSAExcerpt: (() => {
              const at = source.lastIndexOf("function _validateECDSA");
              return at >= 0 ? source.slice(at, at + 1800) : "not found";
            })()
          }));
        } else {
          console.log("H2B_IMPLEMENTATION_SOURCE_STATUS " + match.implementation + " " + contractResponse.status);
        }
      } catch (error:any) {
        console.log("H2B_IMPLEMENTATION_SOURCE_ERROR " + match.implementation + " " + error.message);
      }
    }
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
