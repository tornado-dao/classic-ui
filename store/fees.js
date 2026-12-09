/* eslint-disable no-console */
import { toWei, fromWei, toBN, numberToHex } from 'web3-utils'
import { TornadoFeeOracleV4, TornadoFeeOracleV5 } from '@tornado/tornado-oracles'

const MAINNET_WITHDRAWAL_GAS = 800000
const MAINNET_MIN_PRIORITY_FEE = toBN(300000000) // 0.3 gwei in wei

async function applyMainnetPriorityFee(oracle, gasPriceParams) {
  const provider = oracle.provider

  try {
    const [latestBlock, chainTip] = await Promise.all([
      provider.getBlock('latest'),
      provider.send('eth_maxPriorityFeePerGas', []).catch(() => null)
    ])

    let priorityFee = chainTip ? toBN(chainTip) : toBN(0)
    if (priorityFee.lt(MAINNET_MIN_PRIORITY_FEE)) {
      priorityFee = MAINNET_MIN_PRIORITY_FEE
    }

    const baseFee = toBN(latestBlock.baseFeePerGas.toString())

    return {
      ...gasPriceParams,
      maxPriorityFeePerGas: numberToHex(priorityFee.toString()),
      // 12.5% headroom: covers one full block's max baseFee growth (EIP-1559)
      maxFeePerGas: numberToHex(baseFee.mul(toBN(125)).div(toBN(100)).add(priorityFee).toString())
    }
  } catch (e) {
    console.error('applyMainnetPriorityFee', e)
    return gasPriceParams
  }
}

export const state = () => {
  return {
    gasPriceParams: { gasPrice: toWei(toBN(50), 'gwei') },
    withdrawalNetworkFee: toBN(0),
    withdrawalFeeViaRelayer: toBN(0)
  }
}

export const getters = {
  oracle: (state, getters, rootState, rootGetters) => {
    const netId = Number(rootGetters['metamask/netId'])
    const { url: rpcUrl } = rootState.settings[`netId${netId}`].rpc
    const { gasPrices } = rootGetters['metamask/networkConfig']

    // Return old oracle for backwards compatibility, if chain is ETH Mainnet
    const oracle =
      netId === 1
        ? new TornadoFeeOracleV4(netId, rpcUrl, gasPrices)
        : new TornadoFeeOracleV5(netId, rpcUrl, gasPrices)

    // Mainnet-only: Relayer v4.1.7 validates fees against an 800000 withdrawal gas baseline
    if (netId === 1) {
      const getGasLimit = oracle.getGasLimit.bind(oracle)
      oracle.getGasLimit = (tx, type, bumpPercent) => {
        if (type === 'user_withdrawal') {
          return Promise.resolve(MAINNET_WITHDRAWAL_GAS)
        }
        return getGasLimit(tx, type, bumpPercent)
      }
    }

    return oracle
  },
  getGasPriceParams: (state) => {
    return state.gasPriceParams
  },
  gasPrice: (state, getters) => {
    const { gasPrice, maxFeePerGas } = getters.getGasPriceParams
    return maxFeePerGas || gasPrice
  },
  gasPriceInGwei: (state, getters) => {
    return fromWei(getters.gasPrice, 'gwei')
  }
}

export const mutations = {
  SAVE_GAS_PARAMS(state, payload) {
    state.gasPriceParams = payload
  },
  SAVE_WITHDRAWAL_NETWORK_FEE(state, gasFee) {
    state.withdrawalNetworkFee = gasFee
  },
  SAVE_WITHDRAWAL_FEE_VIA_RELAYER(state, fee) {
    state.withdrawalFeeViaRelayer = fee
  }
}

export const actions = {
  async fetchGasPrice({ getters, dispatch, commit, rootGetters }) {
    const { pollInterval } = rootGetters['metamask/networkConfig']

    try {
      const oracle = getters.oracle
      let gasPriceParams = await oracle.getGasPriceParams()

      const netId = Number(rootGetters['metamask/netId'])
      if (netId === 1 && gasPriceParams.maxPriorityFeePerGas) {
        gasPriceParams = await applyMainnetPriorityFee(oracle, gasPriceParams)
      }

      commit('SAVE_GAS_PARAMS', gasPriceParams)
    } catch (e) {
      console.error('fetchGasPrice', e)
    } finally {
      setTimeout(() => dispatch('fetchGasPrice'), 2000 * pollInterval)
    }
  },
  setDefaultGasPrice({ commit, rootGetters }) {
    const { gasPrices } = rootGetters['metamask/networkConfig']
    commit('SAVE_GAS_PARAMS', { gasPrice: toWei(gasPrices?.fast?.toFixed(9) || 0, 'gwei') })
  },
  async calculateWithdrawalNetworkFee({ getters, commit }, { tx }) {
    const withdrawalGas = await getters.oracle.getGas(tx, 'user_withdrawal')

    commit('SAVE_WITHDRAWAL_NETWORK_FEE', toBN(withdrawalGas))
  },
  async calculateWithdrawalFeeViaRelayer({ dispatch, getters, commit, rootGetters, rootState }, { tx }) {
    const feePercent = rootState.relayer.selectedRelayer.tornadoServiceFee
    const { currency, amount } = rootState.application.selectedStatistic
    const nativeCurrency = rootGetters['metamask/nativeCurrency']
    const { decimals } = rootGetters['metamask/networkConfig'].tokens[currency]

    await dispatch('calculateWithdrawalNetworkFee', { tx })
    if (currency !== nativeCurrency)
      await dispatch('application/setDefaultEthToReceive', { currency }, { root: true })

    const withdrawalFee = await getters.oracle.calculateWithdrawalFeeViaRelayer(
      'user_withdrawal',
      tx,
      feePercent,
      currency.toLowerCase(),
      amount,
      decimals,
      rootState.application.ethToReceive || 0,
      rootState.price.prices[currency.toLowerCase()]
    )

    commit('SAVE_WITHDRAWAL_FEE_VIA_RELAYER', toBN(withdrawalFee))
  }
}
