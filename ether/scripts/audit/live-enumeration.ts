import { JsonRpcProvider, Interface, getAddress } from "ethers";

const RPC = process.env.WHITECHAIN_RPC_PROVIDER || "https://rpc.whitechain.io";
const BRIDGE = getAddress("0x75322502Aef193dab7b18ddD2033fd2450Ef965e");
const bridgeAbi = new Interface([
  "function Mapper() view returns (address)",
  "function mapCounter() view returns (uint256)",
]);
const mapperAbi = new Interface([
  "function mapCounter() view returns (uint256)",
  "function mapInfo(uint256) view returns (uint256 originChainId,uint256 targetChainId,uint8 depositType,uint8 withdrawType,bytes32 originTokenAddress,bytes32 targetTokenAddress,bool useTransfer,bool isAllowed,bool isCoin)",
]);

async function main() {
  const provider = new JsonRpcProvider(RPC);
  const network = await provider.getNetwork();
  if (network.chainId !== 1875n) throw new Error(`Unexpected chain ID: ${network.chainId}`);

  const mapperRaw = await provider.call({ to: BRIDGE, data: bridgeAbi.encodeFunctionData("Mapper") });
  const [mapperAddress] = bridgeAbi.decodeFunctionResult("Mapper", mapperRaw);
  const mapper = getAddress(mapperAddress);
  const counterRaw = await provider.call({ to: mapper, data: mapperAbi.encodeFunctionData("mapCounter") });
  const [counter] = mapperAbi.decodeFunctionResult("mapCounter", counterRaw);

  console.log(JSON.stringify({
    chainId: network.chainId.toString(),
    bridgeProxy: BRIDGE,
    mapper,
    mapCounter: counter.toString()
  }, null, 2));

  const maps: any[] = [];
  for (let i = 1n; i <= counter; i++) {
    const raw = await provider.call({ to: mapper, data: mapperAbi.encodeFunctionData("mapInfo", [i]) });
    const m = mapperAbi.decodeFunctionResult("mapInfo", raw);
    const row = {
      mapId: i.toString(),
      originChainId: m.originChainId.toString(),
      targetChainId: m.targetChainId.toString(),
      depositType: Number(m.depositType),
      withdrawType: Number(m.withdrawType),
      originTokenAddress: m.originTokenAddress,
      targetTokenAddress: m.targetTokenAddress,
      useTransfer: m.useTransfer,
      isAllowed: m.isAllowed,
      isCoin: m.isCoin,
    };
    maps.push(row);
    console.log("MAP " + JSON.stringify(row));
  }

  const groups = new Map<string, any[]>();
  for (const m of maps.filter(m => m.isAllowed && m.withdrawType === 0 && m.depositType !== 0)) {
    const key = [m.originChainId, m.targetChainId, m.targetTokenAddress].join(":");
    groups.set(key, [...(groups.get(key) || []), m]);
  }
  const collisions = [...groups.values()].filter(group =>
    group.some(m => m.isCoin) && group.some(m => !m.isCoin)
  );
  console.log("H2A_LIVE_COLLISIONS " + JSON.stringify(collisions));

  // Blockscout's public search index may expose other deployed Bridge proxies.
  try {
    const response = await fetch("https://explorer.whitechain.io/api/v2/search?q=Bridge");
    if (response.ok) {
      const data: any = await response.json();
      console.log("EXPLORER_BRIDGE_SEARCH " + JSON.stringify(data.items || data));
    } else {
      console.log("EXPLORER_BRIDGE_SEARCH_STATUS " + response.status);
    }
  } catch (error: any) {
    console.log("EXPLORER_BRIDGE_SEARCH_ERROR " + error.message);
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
