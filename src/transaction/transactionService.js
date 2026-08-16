const state = require('../state');
const config = require('../config');
const { log, flushTrace } = require('../logger');
const walletService = require('../wallet/walletService');
const subtensorClient = require('../chain/subtensorClient');
const subnetCache = require('../chain/subnetCache');

const PRICE_SCALE = 1_000_000_000n;
const SLIPPAGE_SCALE = 1_000_000n;

function decimalToScaledBigInt(value, scaleDigits) {
  const match = String(value ?? '').trim().match(/^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i);
  if (!match) throw new Error(`Invalid decimal value: ${value}`);

  const fraction = match[2] || '';
  const digits = BigInt(`${match[1]}${fraction}`);
  const exponent = Number(match[3] || 0) - fraction.length + scaleDigits;
  return exponent >= 0
    ? digits * (10n ** BigInt(exponent))
    : digits / (10n ** BigInt(-exponent));
}

function toLimitPricePlanck(maxPriceLimit) {
  const limit = decimalToScaledBigInt(maxPriceLimit, 9);
  if (limit <= 0n) {
    throw new Error('Strategy 1 fixed max price must be greater than 0');
  }
  return limit;
}

function applySlippage(price, slippageLimit) {
  const slippage = Number(slippageLimit);
  if (!Number.isFinite(slippage) || slippage <= 0 || slippage > 1) {
    throw new Error('Slippage limit must be greater than 0 and no more than 1');
  }

  const parts = decimalToScaledBigInt(slippageLimit, 6);
  return price + ((price * parts) / SLIPPAGE_SCALE);
}

function buildFixedLimitStakeTx(hotkey, netuid, amountBigInt, maxPriceLimit, allowPartial = null) {
  if (!subtensorClient.isConnected() || !subtensorClient.hasAddStakeLimit()) {
    throw new Error('Current node/runtime does not support addStakeLimit');
  }
  const effectiveAllowPartial = allowPartial === null
    ? config.getSettings().allowPartialStaking !== false
    : allowPartial;
  return subtensorClient.buildAddStakeLimitTx(
    hotkey,
    netuid,
    amountBigInt,
    toLimitPricePlanck(maxPriceLimit),
    effectiveAllowPartial
  );
}

function buildCachedSlippageStakeTx(hotkey, netuid, amountBigInt, currentPrice, slippageLimit) {
  if (!subtensorClient.isConnected() || !subtensorClient.hasAddStakeLimit()) {
    throw new Error('Current node/runtime does not support addStakeLimit');
  }

  const price = BigInt(currentPrice);
  if (price <= 0n) {
    throw new Error('Current subnet price must be greater than 0');
  }

  const limitPrice = applySlippage(price, slippageLimit);
  const allowPartial = config.getSettings().allowPartialStaking !== false;
  return subtensorClient.buildAddStakeLimitTx(
    hotkey,
    netuid,
    amountBigInt,
    limitPrice,
    allowPartial
  );
}

async function buildStakeTx(hotkey, netuid, amountBigInt, slippageLimit, maxPriceLimit = 0, passedPrice = null) {
  const hasLimitCall = subtensorClient.hasAddStakeLimit();
  const hasLimitProtection = (slippageLimit !== undefined && slippageLimit !== null && slippageLimit > 0) ||
                            (maxPriceLimit !== undefined && maxPriceLimit !== null && maxPriceLimit > 0);

  if (hasLimitProtection) {
    if (hasLimitCall) {
      let currentPrice = passedPrice;
      if (currentPrice === null) {
        currentPrice = await subnetCache.getSubnetPrice(netuid);
      }

      if (currentPrice !== null) {
        const settings = config.getSettings();
        const price = BigInt(currentPrice);
        const maxLimitBig = maxPriceLimit > 0 ? toLimitPricePlanck(maxPriceLimit) : null;

        // 二次保底校验最高价格限价
        if (maxLimitBig !== null && price > maxLimitBig) {
          const priceInTao = Number(price) / Number(PRICE_SCALE);
          throw new Error(`Price exceeds limit: current ${priceInTao.toFixed(4)} TAO/Alpha, limit ${maxPriceLimit.toFixed(4)} TAO/Alpha`);
        }

        let limitPrice;
        if (slippageLimit > 0 && maxPriceLimit > 0) {
          const slipLimitBig = applySlippage(price, slippageLimit);
          limitPrice = slipLimitBig < maxLimitBig ? slipLimitBig : maxLimitBig;
        } else if (slippageLimit > 0) {
          limitPrice = applySlippage(price, slippageLimit);
        } else {
          limitPrice = maxLimitBig;
        }

        const allowPartial = settings.allowPartialStaking !== false;
        return subtensorClient.buildAddStakeLimitTx(hotkey, netuid, amountBigInt, limitPrice, allowPartial);
      } else {
        log('WARN', `⚠️ [限价保护] 未能获取到子网 #${netuid} 的当前价格，限价保护失效！已自动降级为市价质押（普通 addStake 交易），以优先保证打新速度。`);
      }
    } else {
      log('WARN', `⚠️ [限价保护] 链上节点不支持限价质押方法，已自动降级为市价质押（普通 addStake 交易）。`);
    }
  }
  return subtensorClient.buildAddStakeTx(hotkey, netuid, amountBigInt);
}

async function sendTx(tx, pair, txTimeoutMs = 15000, nonce = null, meta = null) {
  return new Promise(async (resolve) => {
    let unsubscribe = null;
    let settled = false;
    let txHash = null;
    const isEmissionDiagnostic = meta?.label?.startsWith('排放开启抢跑');
    const address = pair.address;
    const startTime = Date.now();

    const reservedNonce = nonce !== null ? nonce : walletService.reserveNonce(address);
    if (reservedNonce === null) {
      if (!meta || !meta.isPrivate) {
        log('ERROR', `❌ [交易终止] 钱包【${address.slice(-6)}】本地 Nonce 未就绪，中止发送交易！`);
      }
      return resolve({ success: false, error: 'Local nonce not ready' });
    }

    const options = {};
    options.nonce = reservedNonce;

    // 统一设置交易为 Mortal Era
    if (state.cachedBlockHash && state.currentBlockHeight > 0) {
      options.blockHash = state.cachedBlockHash;
      options.era = { period: 8, current: state.currentBlockHeight };
    } else {
      options.era = 0;
    }

    const finish = (result) => {
      if (settled) return;
      settled = true;
      walletService.releaseNonce(address, reservedNonce);
      clearTimeout(timeout);
      if (typeof unsubscribe === 'function') unsubscribe();
      resolve(result);
    };

    const timeout = setTimeout(() => {
      if (isEmissionDiagnostic) {
        log('WARN', `[策略4/诊断-超时] 哈希: ${txHash || '未完成签名'} | ${txTimeoutMs}ms 内未收到最终交易回执`);
      }
      walletService.refreshNonceForwardOnly(address);
      finish({ success: false, error: 'Transaction timeout' });
    }, txTimeoutMs);

    try {
      const signStartTime = Date.now();
      if (meta?.fastSign) {
        if (!state.api || !state.cachedBlockHash || state.currentBlockHeight <= 0) {
          throw new Error('Fast signing context is not ready');
        }
        tx.sign(pair, {
          nonce: reservedNonce,
          blockHash: state.cachedBlockHash,
          era: state.api.registry.createType('ExtrinsicEra', {
            period: 8,
            current: state.currentBlockHeight
          }),
          genesisHash: state.api.genesisHash,
          runtimeVersion: state.api.runtimeVersion,
          signedExtensions: state.api.registry.signedExtensions,
          version: state.api.extrinsicType
        });
      } else {
        await tx.signAsync(pair, options);
      }
      const signDuration = Date.now() - signStartTime;
      const signedTxHex = tx.toHex();
      txHash = tx.hash.toHex();
      const signedAt = Date.now();
      const buildDuration = signedAt - startTime;

      const callDetails = `${tx.method.section}.${tx.method.method}`;
      subtensorClient.broadcastSignedTx(signedTxHex);
      const broadcastAt = Date.now();

      tx.send(({ status, events, dispatchError }) => {
        if (isEmissionDiagnostic) {
          log(
            'INFO',
            `[策略4/诊断-回执] 哈希: ${txHash} | 状态: ${status.type} | ` +
              `已进块: ${status.isInBlock} | 已最终确认: ${status.isFinalized} | ` +
              `执行错误: ${dispatchError ? dispatchError.toString() : '无'}`
          );
        }
        if (status.isInBlock || status.isFinalized) {
          walletService.refreshWalletState(address, true).catch(() => {});
          if (dispatchError) {
            let errorInfo = dispatchError.toString();
            if (dispatchError.isModule) {
              const decoded = subtensorClient.findMetaError(dispatchError);
              if (decoded) {
                errorInfo = `${decoded.section}.${decoded.name}: ${decoded.docs.join(' ')}`;
              }
            }
            finish({ success: false, error: errorInfo });
          } else {
            const blockHash = status.isInBlock ? status.asInBlock : status.asFinalized;

            Promise.resolve().then(async () => {
              let blockNumber = null;
              let txIndex = -1;
              try {
                if (subtensorClient.isConnected()) {
                  const block = await subtensorClient.getBlock(blockHash);
                  if (block && block.block) {
                    blockNumber = block.block.header.number.toNumber();
                    txIndex = block.block.extrinsics.findIndex(x => x.hash.toHex() === tx.hash.toHex());
                  }
                }
              } catch (err) {}

              finish({
                success: true,
                hash: tx.hash.toHex(),
                blockHash: blockHash.toHex(),
                blockNumber: blockNumber,
                txIndex: txIndex >= 0 ? txIndex : null,
                events: events || []
              });
            });
          }
        } else if (status.isError) {
          walletService.refreshNonceForwardOnly(address);
          finish({ success: false, error: 'Chain transaction error' });
        }
      }).then((unsub) => {
        if (settled && typeof unsub === 'function') unsub();
        else unsubscribe = unsub;
      }).catch(error => {
        if (isEmissionDiagnostic) {
          log('ERROR', `[策略4/诊断-订阅异常] 哈希: ${txHash} | 原因: ${error.message}`);
        }
        walletService.refreshNonceForwardOnly(address);
        finish({ success: false, error: error.message });
      });

      if (meta && meta.trace) {
        flushTrace(meta.trace);
      }
      if (meta && meta.afterBroadcast && !meta.afterBroadcast.flushed) {
        meta.afterBroadcast.flushed = true;
        for (const fn of meta.afterBroadcast) {
          setImmediate(fn);
        }
      }
      const latencyStr = (meta && meta.detectedAt) ? ` | 距交易池触发: ${broadcastAt - meta.detectedAt}ms` : '';
      if (!meta || !meta.isPrivate) {
        log(
          'INFO',
          `[发送交易] 钱包【${pair.address.slice(-6)}】已签名并广播 ${callDetails} | ` +
            `Nonce: ${reservedNonce} | 哈希: ${tx.hash.toHex()} | ` +
            `签名耗时: ${signDuration}ms | 本地构建耗时: ${buildDuration}ms | ` +
            `广播前准备: ${broadcastAt - signedAt}ms${latencyStr}`,
          broadcastAt
        );
      }
    } catch (err) {
      walletService.refreshNonceForwardOnly(address);
      finish({ success: false, error: `Signing failed: ${err.message}` });
    }
  });
}

async function sendStrategicTx(tx, pair, txTimeoutMs = 15000, meta = null) {
  const res = await sendTx(tx, pair, txTimeoutMs, null, meta);
  if (res.success) {
    return {
      success: true,
      hash: res.hash,
      blockHash: res.blockHash,
      blockNumber: res.blockNumber,
      txIndex: res.txIndex
    };
  }
  return { success: false, error: res.error };
}

module.exports = {
  buildStakeTx,
  buildFixedLimitStakeTx,
  buildCachedSlippageStakeTx,
  sendStrategicTx
};
