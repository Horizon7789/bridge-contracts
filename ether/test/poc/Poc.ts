import hre from "hardhat";
import { expect } from "chai";
import * as coreDeployment from "../../ignition/core/deployment";
import * as GlobalConfig from "../utils/GlobalConfig";

describe("PoC: Whitechain bridge replay and signature binding", function () {
  let deployer: any, emergency: any, multisig: any, relayer: any, user: any, recipient: any;
  let mapper: any, bridge: any, chainId: bigint;
  const pad = (address: string) => hre.ethers.zeroPadValue(address, 32);

  async function token(): Promise<any> {
    return coreDeployment.deployContract(true, GlobalConfig.EXAMPLE_TOKEN_CONTRACT_NAME, deployer, [10n ** 27n]);
  }

  async function deployBridge(mapperAddress: string): Promise<any> {
    const { contract } = await coreDeployment.deployUUPSProxy(
      true, GlobalConfig.BRIDGE_CONTRACT_NAME, deployer, "initialize",
      { mapperAddress, emergencyAddress: emergency.address, multisigAddress: multisig.address, relayerAddress: relayer.address }
    );
    return contract;
  }

  beforeEach(async function () {
    [deployer, emergency, multisig, relayer, user, recipient] = await hre.ethers.getSigners();
    chainId = (await hre.ethers.provider.getNetwork()).chainId;
    const { contract } = await coreDeployment.deployUUPSProxy(
      true, GlobalConfig.MAIN_UTILS_ROUTE + "mapper/Mapper.sol:Mapper", deployer, "initialize",
      { emergencyAddress: emergency.address, multisigAddress: multisig.address }
    );
    mapper = contract;
    bridge = await deployBridge(await mapper.getAddress());
  });

  it("H1: receiveTokens pays twice when the relayer resubmits the same externalId", async function () {
    const targetToken = await token();
    const originToken = await token();

    await mapper.connect(multisig).registerMapping({
      originChainId: BigInt(GlobalConfig.WHITECHAIN_DEVNET_ID), targetChainId: chainId,
      depositType: 0, withdrawType: 1,
      originTokenAddress: pad(await originToken.getAddress()),
      targetTokenAddress: pad(await targetToken.getAddress()),
      useTransfer: false, isAllowed: true, isCoin: false,
    });

    await targetToken.transfer(await bridge.getAddress(), 1000n);
    await bridge.connect(multisig).setDailyLimit(pad(await targetToken.getAddress()), relayer.address, 1000n);

    const params = {
      externalId: hre.ethers.id("origin-tx-0xabc-log-0"),
      mapId: await mapper.mapCounter(), amount: 300n,
      fromAddress: pad(user.address), toAddress: pad(recipient.address),
    };

    await bridge.connect(relayer).receiveTokens(params);
    await bridge.connect(relayer).receiveTokens(params);
    expect(await targetToken.balanceOf(recipient.address)).to.equal(600n);
    expect(await targetToken.balanceOf(await bridge.getAddress())).to.equal(400n);
  });

  async function setupTwoMappingsSameTarget() {
    const targetToken = await token();
    const coinOriginIdentifier = await token();
    const worthlessOriginToken = await token();
    const remoteChainId = BigInt(GlobalConfig.WHITECHAIN_DEVNET_ID);
    const base = {
      originChainId: chainId, targetChainId: remoteChainId,
      depositType: 1, withdrawType: 0,
      targetTokenAddress: pad(await targetToken.getAddress()),
      useTransfer: false, isAllowed: true,
    };

    await mapper.connect(multisig).registerMapping({
      ...base, originTokenAddress: pad(await coinOriginIdentifier.getAddress()), isCoin: true,
    });
    const coinMapId = await mapper.mapCounter();

    await mapper.connect(multisig).registerMapping({
      ...base, originTokenAddress: pad(await worthlessOriginToken.getAddress()), isCoin: false,
    });
    const tokenMapId = await mapper.mapCounter();
    return { targetToken, worthlessOriginToken, coinMapId, tokenMapId };
  }

  async function relayerSign(sender: string, toAddress: string, mapId: bigint, gasAmount: bigint, amount: bigint) {
    const mapInfo = await mapper.mapInfo(mapId);
    const deadline = BigInt((await hre.ethers.provider.getBlock("latest"))!.timestamp) + 3600n;
    const salt = hre.ethers.id("whitechain-poc-salt");
    const hash = hre.ethers.solidityPackedKeccak256(
      ["address", "bytes32", "bytes32", "uint256", "uint256", "uint256", "uint256", "uint64", "bytes32"],
      [sender, toAddress, mapInfo.targetTokenAddress, gasAmount, amount, mapInfo.originChainId, mapInfo.targetChainId, deadline, salt]
    );
    const signature = hre.ethers.Signature.from(await relayer.signMessage(hre.ethers.getBytes(hash)));
    return { r: signature.r, s: signature.s, salt, deadline, v: signature.v };
  }

  it("H2a: a coin-mapping signature is accepted for a token mapping sharing the target token", async function () {
    const { targetToken, worthlessOriginToken, coinMapId, tokenMapId } = await setupTwoMappingsSameTarget();
    const toAddress = pad(recipient.address);
    const amount = 100n;
    const gasAmount = 1n;
    const signature = await relayerSign(user.address, toAddress, coinMapId, gasAmount, amount);

    await worthlessOriginToken.transfer(user.address, amount);
    await worthlessOriginToken.connect(user).approve(await bridge.getAddress(), amount);

    const tx = await bridge.connect(user).bridgeTokens(
      { bridgeParams: { mapId: tokenMapId, amount, toAddress }, ECDSAParams: signature },
      { value: gasAmount }
    );
    const receipt = await tx.wait();

    expect(await hre.ethers.provider.getBalance(await bridge.getAddress())).to.equal(gasAmount);
    expect(await worthlessOriginToken.balanceOf(await bridge.getAddress())).to.equal(amount);
    const deposit = receipt.logs.map((log: any) => {
      try { return bridge.interface.parseLog(log); } catch { return null; }
    }).find((parsed: any) => parsed && parsed.name === "Deposit");

    expect(deposit.args.targetTokenAddress).to.equal(pad(await targetToken.getAddress()));
    expect(deposit.args.amount).to.equal(amount);
  });

  it("H2b: the same relayer signature is accepted by a second Bridge proxy", async function () {
    const { worthlessOriginToken, tokenMapId } = await setupTwoMappingsSameTarget();
    const bridge2 = await deployBridge(await mapper.getAddress());
    const toAddress = pad(recipient.address);
    const amount = 50n;
    const gasAmount = 0n;
    const signature = await relayerSign(user.address, toAddress, tokenMapId, gasAmount, amount);
    const mapInfo = await mapper.mapInfo(tokenMapId);
    const replayHash = hre.ethers.solidityPackedKeccak256(
      ["address", "bytes32", "bytes32", "uint256", "uint256", "uint256", "uint256", "uint64", "bytes32"],
      [
        user.address, toAddress, mapInfo.targetTokenAddress, gasAmount, amount,
        mapInfo.originChainId, mapInfo.targetChainId, signature.deadline, signature.salt,
      ]
    );
    const relayerRole = hre.ethers.id("RELAYER_ROLE");

    expect(await bridge.hasRole(relayerRole, relayer.address)).to.equal(true);
    expect(await bridge2.hasRole(relayerRole, relayer.address)).to.equal(true);
    expect(await bridge.usedHashes(replayHash)).to.equal(false);
    expect(await bridge2.usedHashes(replayHash)).to.equal(false);

    await worthlessOriginToken.transfer(user.address, amount * 2n);
    await worthlessOriginToken.connect(user).approve(await bridge.getAddress(), amount);
    await worthlessOriginToken.connect(user).approve(await bridge2.getAddress(), amount);

    const params = { bridgeParams: { mapId: tokenMapId, amount, toAddress }, ECDSAParams: signature };
    await bridge.connect(user).bridgeTokens(params);
    expect(await bridge.usedHashes(replayHash)).to.equal(true);
    expect(await bridge2.usedHashes(replayHash)).to.equal(false);

    // The second proxy has independent replay-protection storage and accepts the same signature.
    await bridge2.connect(user).bridgeTokens(params);
    expect(await bridge2.usedHashes(replayHash)).to.equal(true);
    expect(await worthlessOriginToken.balanceOf(await bridge.getAddress())).to.equal(amount);
    expect(await worthlessOriginToken.balanceOf(await bridge2.getAddress())).to.equal(amount);
  });
});
