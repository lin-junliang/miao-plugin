import { Cfg, Data } from '#miao'
import { MysApi } from '#miao.models'

let { diyCfg } = await Data.importCfg('profile')
import ProfileServ from './ProfileServ.js'
import ProfileReq from './ProfileReq.js'

import enkaApi from './api/EnkaApi.js'
import miaoApi from './api/MiaoApi.js'
import mggApi from './api/MggApi.js'
import hutaoApi from './api/HutaoApi.js'
import homoApi from './api/HomoApi.js'
import avocadoApi from './api/AvocadoApi.js'
import enkaHSRApi from './api/EnkaHSRApi.js'
import mysPanelApi from './api/MysPanelApi.js'
import mysPanelHSRApi from './api/MysPanelHSRApi.js'
import { customGsApi, customSrApi } from './api/CustomApi.js'

const apis = {
  miao: miaoApi,
  mgg: mggApi,
  enka: enkaApi,
  hutao: hutaoApi,
  homo: homoApi,
  mysPanel: mysPanelApi,
  avocado: avocadoApi,
  enkaHSR: enkaHSRApi,
  mysPanelHSR: mysPanelHSRApi,
  customGs: customGsApi,
  customSr: customSrApi
}

// 全部面板服务失败后的冷却时长（秒），冷却期内直接走米游社更新面板
const FAIL_CD = 600

// 自动模式的候选链，不含付费喵Api
const CHAINS = {
  gs: ['enka', 'mgg', 'hutao', 'customGs'],
  sr: ['homo', 'avocado', 'enkaHSR', 'customSr']
}

// 面板服务编号 2~5 对应的服务 key
const IDX_SERV = {
  gs: { 2: 'enka', 3: 'mgg', 4: 'hutao', 5: 'customGs' },
  sr: { 2: 'homo', 3: 'avocado', 4: 'enkaHSR', 5: 'customSr' }
}

// 自动模式停留的服务，key: `${game}:${servType}`
const stickyServ = {}

const servs = {}

// 全服务失败冷却按 游戏 + 服务器类型（0官服/1B服/2外服）独立计时，避免跨服连坐
const failKey = (game, servType = 0) => `miao:profile-allfail:${game}:${servType}`

const Serv = {
  // 该 uid 属于哪类服务器：0 官服 1 B服 2 外服
  servType (uid) {
    return { 1: 0, 2: 0, 3: 0, 4: 0, 5: 1, 6: 2, 7: 2, 8: 2, 18: 2, 9: 2 }[String(uid).slice(0, -8)] || 0
  },

  // 当前生效的服务编号（0~5），支持三位数字分服务器配置
  cfgIdx (game, servType) {
    let cfg = (Cfg.get(game === 'gs' ? 'profileServer' : 'srProfileServer', '0') || '0').toString()
    return cfg[servType] || cfg[0] || '0'
  },

  // 是否有可用的喵Api token
  hasMiaoToken () {
    let token = diyCfg?.miaoApi?.token
    let qq = diyCfg?.miaoApi?.qq
    return !!(qq && token && token.length === 32 && !/^test/.test(token))
  },

  // 自动模式的候选链，自定义服务未填地址时不参与
  chain (game) {
    return (CHAINS[game] || CHAINS.gs).filter((key) => {
      if (key !== 'customGs' && key !== 'customSr') return true
      let serv = Serv.serv(key)
      return !!(serv.execFn('getUrl', [], '') || serv.getCfg('url'))
    })
  },

  // 编号转服务 key
  idxServ (game, idx) {
    return (IDX_SERV[game] || IDX_SERV.gs)[idx]
  },

  // 根据UID获取 ProfileServ（供渲染层查询服务名使用）
  getServ (uid, game = 'gs', fromMys = false) {
    if (fromMys) {
      return Serv.serv(game === 'sr' ? 'mysPanelHSR' : 'mysPanel')
    }
    let servType = Serv.servType(uid)
    let idx = Serv.cfgIdx(game, servType)
    if (idx === '0' || idx === '1') {
      if (Serv.hasMiaoToken()) return Serv.serv('miao')
      return Serv.serv(Serv.chain(game)[0])
    }
    return Serv.serv(Serv.idxServ(game, idx) || Serv.chain(game)[0])
  },

  // 根据key获取ProfileServ
  serv (key) {
    if (!servs[key]) {
      servs[key] = new ProfileServ(apis[key])
    }
    return servs[key]
  },

  // 发起请求
  async req (e, player, fromMys = false) {
    let req = ProfileReq.create(e, player.game)
    if (!req) {
      return false
    }
    let { uid } = player
    let game = player.game
    let isGs = game !== 'sr'

    // 从米游社更新：不参与候选链
    if (fromMys) {
      let ret = await Serv.tryServ(e, player, req, Serv.serv(isGs ? 'mysPanel' : 'mysPanelHSR'), false)
      return ret
    }

    let servType = Serv.servType(uid)
    let idx = Serv.cfgIdx(game, servType)
    // 自动（0）与喵Api（1）失败后切换候选；2~5 为硬指定，不切换
    let isAuto = idx === '0' || idx === '1'

    // 全部服务近期都失败过：有 CK 直接走米游社兜底；未绑定 CK 仍继续尝试完整外部服务链
    if (isAuto && (await redis.get(failKey(game, servType)))) {
      let ckMys = await Serv.getCkMys(e)
      if (ckMys) {
        logger.mark(`[面板] ${uid}：面板服务冷却中，改用米游社更新面板`)
        return await Serv.fallbackMys(e, player, req, ckMys)
      }
      logger.mark(`[面板] ${uid}：面板服务冷却中，未绑定CK，继续尝试外部面板服务`)
    }

    let list
    if (idx === '0') {
      list = Serv.chain(game)
    } else if (idx === '1') {
      list = ['miao', ...Serv.chain(game)]
    } else {
      list = [Serv.idxServ(game, idx) || Serv.chain(game)[0]]
    }

    // 自动/喵Api 模式优先使用上次停留的服务
    let stickyKey = `${game}:${servType}`
    let stuck = isAuto ? stickyServ[stickyKey] : null
    if (stuck && list.includes(stuck)) {
      list = [stuck, ...list.filter((key) => key !== stuck)]
    }

    for (let i = 0; i < list.length; i++) {
      let key = list[i]
      let serv = Serv.serv(key)
      let ok = await Serv.tryServ(e, player, req, serv, isAuto)
      if (ok !== false) {
        if (isAuto) {
          stickyServ[stickyKey] = key
          await redis.del(failKey(game, servType))
        }
        return ok || 0
      }
      // 展柜未开/未开显示详情：换服务结果一样，直接按原提示返回
      if (req.failReason === 'empty') {
        req.emitErr('empty', 5 * 60)
        return false
      }
      logger.mark(
        `[面板] ${uid}：${serv.name} 更新失败${isAuto && i < list.length - 1 ? '，切换下一个服务' : ''}`
      )
    }

    // 2~5 硬指定：失败提示已由该服务发出，不切换
    if (!isAuto) {
      return false
    }

    // 自动模式全部失败：进入冷却，走兜底
    await redis.set(failKey(game, servType), '1', { EX: FAIL_CD })
    return await Serv.fallbackMys(e, player, req)
  },

  // 请求单个服务，失败不回复（quiet 时），失败原因记录在 req.failReason
  async tryServ (e, player, req, serv, quiet = false) {
    req.silentErr = !!quiet
    req.failReason = ''
    req.serv = serv
    try {
      player._update = []
      let ret = await req.requestProfile(player, serv)
      if (ret === false) {
        return false
      }
      e._lastProfileServName = serv.name
      return player._update?.length || 1
    } catch (err) {
      logger.error(`[面板] ${player.uid}：${serv.name} 请求异常：${err?.message || err}`)
      req.failReason = 'error'
      return false
    } finally {
      req.silentErr = false
    }
  },

  // 初始化带可用 CK 的 MysApi；未绑定 CK 或初始化异常时返回 null（不发起米游社请求）
  async getCkMys (e) {
    try {
      let mys = await MysApi.init(e, 'cookie')
      if (mys?.ck || mys?.ckInfo?.ck) {
        return mys
      }
    } catch (err) {
      // 未绑定 CK 或初始化失败均视为无可用 CK
    }
    return null
  },

  // 兜底：绑定了 CK 才走米游社更新面板；否则按维护提示结束，不提示米游社更新指令
  async fallbackMys (e, player, req, mys = null) {
    let game = player.game
    let isGs = game !== 'sr'
    mys = mys || await Serv.getCkMys(e)
    if (!mys) {
      req.emitErr(`UID${player.uid}更新面板失败，可能是面板服务维护中，请稍后重试...`)
      return false
    }
    logger.mark(`[面板] ${player.uid}：改用米游社更新面板`)
    let ok = await Serv.tryServ(e, player, req, Serv.serv(isGs ? 'mysPanel' : 'mysPanelHSR'), true)
    if (ok === false) {
      req.emitErr(`UID${player.uid}更新面板失败，可能是面板服务维护中，请稍后重试...`)
      return false
    }
    req.msg('面板服务暂不可用，已改用米游社更新面板')
    return ok || 0
  }
}

export default Serv
