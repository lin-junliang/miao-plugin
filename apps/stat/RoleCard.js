import lodash from 'lodash'
import { Cfg, Common, Data } from '#miao'
import { MysApi } from '#miao.models'

const CARD_COUNT = 22
const MAX_RANK_USERS = 14
const roleCardCacheKey = (groupId) => `miao:role-card:exchange:v2:${groupId}`

// 注意：miao-plugin 的 App 注册会把正则转成字符串，路由正则不能带 i 等 flags。
export const roleCardExchangeReg = /^#*(?:喵喵)?(?:(?:月谕|月喻|越狱|幻想|幻境|剧诗|幻想真境剧诗)(?:圣牌|卡片|卡牌|塔罗牌|card|tarot)?|圣牌)(?:交换|互换|换牌)(?:\s*(.*))?$/

async function getRoleCardState (e) {
  let mys = await MysApi.init(e, 'cookie')
  if (!mys || !mys.uid) {
    return false
  }
  let uid = mys.uid
  let resRole = await mys.getRoleCombat(true)
  let tarotCardState = Data.getVal(resRole, 'tarot_card_state')
  if (!tarotCardState) {
    return { uid, tarotCardState: false }
  }
  return { uid, tarotCardState }
}

function getCardList (tarotCardState) {
  return lodash.map(tarotCardState?.list || [], (card) => {
    let num = Math.max(0, Number(card?.unlock_num || 0))
    return {
      name: card?.name || '',
      icon: card?.icon || '',
      num,
      owned: !!card?.is_unlock && num > 0
    }
  }).filter(card => card.name)
}

function getSenderName (e) {
  return lodash.truncate(e.sender?.card || e.sender?.nickname || e.nickname || `${e.user_id}`, { length: 12 })
}

async function saveRoleCardState (e, uid, tarotCardState) {
  if (!e.group_id || !uid || !tarotCardState) {
    return
  }
  let cacheKey = roleCardCacheKey(e.group_id)
  let userData = {
    qq: e.user_id,
    uid,
    name: getSenderName(e),
    time: Date.now(),
    tarot_card_state: tarotCardState
  }
  await redis.hSet(cacheKey, `${e.user_id}`, JSON.stringify(userData))
  // 群收藏长期保留；persist 用于清除旧版本写入的 30 天 TTL。
  await redis.persist(cacheKey)
}

async function getGroupRoleCardStates (groupId) {
  let ret = {}
  let cacheData = await redis.hGetAll(roleCardCacheKey(groupId))
  lodash.forEach(cacheData, (userData, qq) => {
    try {
      ret[qq] = JSON.parse(userData)
    } catch (err) {
      logger.warn(`月谕圣牌交换缓存解析失败：${qq}`)
    }
  })
  return ret
}

function matchCardName (name, keyword) {
  if (!name || !keyword) {
    return false
  }
  return name === keyword || name.includes(keyword)
}

function getExchangeCardName (e) {
  let rawMsg = (e.original_msg || e.msg || '').trim()
  let match = roleCardExchangeReg.exec(rawMsg)
  return (match?.[1] || '').trim()
}

function buildCardIconMap (selfState, cacheData) {
  let map = {}
  lodash.forEach(getCardList(selfState), (card) => {
    if (card.icon) {
      map[card.name] = card.icon
    }
  })
  lodash.forEach(cacheData, (userData) => {
    if (!userData.tarot_card_state) {
      return
    }
    lodash.forEach(getCardList(userData.tarot_card_state), (card) => {
      if (card.icon && !map[card.name]) {
        map[card.name] = card.icon
      }
    })
  })
  return map
}

function getFrameIcon (selfList, iconMap) {
  return lodash.find(selfList, card => card.icon)?.icon ||
    lodash.find(iconMap, icon => !!icon) || ''
}

function cardView (name, icon, frameIcon, options = {}) {
  return {
    name,
    icon: icon || '',
    frameIcon: frameIcon || '',
    cls: options.cls || '',
    badge: options.badge || 0,
    placeholder: !!options.placeholder,
    title: options.title || name
  }
}

function buildChipCards (names, iconMap, frameIcon) {
  return names.map(name => cardView(name, iconMap[name], frameIcon))
}

function buildSelfCards (selfList, frameIcon) {
  return selfList.map((card) => {
    if (card.owned) {
      return cardView(card.name, card.icon, frameIcon, {
        badge: card.num > 1 ? card.num : 0,
        cls: card.num > 1 ? 'extra' : '',
        title: `${card.name} · ${card.num} 张`
      })
    }
    return cardView(card.name, '', frameIcon, {
      placeholder: true,
      title: `${card.name} · 未获得`
    })
  })
}

function buildRankCards (selfList, otherMap, iconMap, frameIcon, laneSets) {
  return selfList.map((selfCard) => {
    let name = selfCard.name
    let otherCard = otherMap[name]
    let otherOwned = !!otherCard?.owned
    let icon = otherCard?.icon || iconMap[name] || ''

    if (!otherOwned) {
      return cardView(name, icon, frameIcon, {
        placeholder: true,
        cls: laneSets.give.has(name) ? 'give' : '',
        title: laneSets.give.has(name) ? `${name} · 你可送出` : `${name} · TA 未获得`
      })
    }

    if (!selfCard.owned) {
      if (otherCard.num > 1) {
        return cardView(name, icon, frameIcon, {
          badge: otherCard.num,
          cls: 'recv',
          title: `${name} · TA 有 ${otherCard.num} 张`
        })
      }
      return cardView(name, icon, frameIcon, {
        cls: 'maybe',
        title: `${name} · TA 持有你缺少的牌`
      })
    }

    if (otherCard.num > 1) {
      return cardView(name, icon, frameIcon, {
        badge: otherCard.num,
        cls: 'extra',
        title: `${name} · TA 有 ${otherCard.num} 张`
      })
    }

    return cardView(name, icon, frameIcon, { title: name })
  })
}

function getTier (give, recv, maybe) {
  if (give.length && recv.length) {
    return 1
  }
  if (give.length && maybe.length) {
    return 2
  }
  if (recv.length || maybe.length) {
    return 3
  }
  if (give.length) {
    return 4
  }
  return 0
}

function buildRankUser ({ qq, userData, selfList, iconMap, frameIcon, keyword }) {
  let otherList = getCardList(userData.tarot_card_state)
  let otherMap = lodash.keyBy(otherList, 'name')
  let giveNames = []
  let recvNames = []
  let maybeNames = []

  lodash.forEach(selfList, (selfCard) => {
    let name = selfCard.name
    let otherCard = otherMap[name]

    if (!otherCard?.owned) {
      let canGive = keyword ? matchCardName(name, keyword) : selfCard.num > 1
      if (canGive) {
        giveNames.push(name)
      }
      return
    }

    if (!selfCard.owned) {
      if (otherCard.num > 1) {
        recvNames.push(name)
      } else {
        maybeNames.push(name)
      }
    }
  })

  let tier = getTier(giveNames, recvNames, maybeNames)
  if (!tier) {
    return null
  }

  let laneSets = {
    give: new Set(giveNames),
    recv: new Set(recvNames),
    maybe: new Set(maybeNames)
  }

  return {
    qq,
    uid: userData.uid || '',
    name: userData.name || qq,
    tier,
    tierClass: `t${tier}`,
    tierText: {
      1: '双向互换',
      2: '可换我缺',
      3: 'TA可给我',
      4: '仅可送出'
    }[tier],
    score: giveNames.length + recvNames.length,
    potential: maybeNames.length,
    cards: buildRankCards(selfList, otherMap, iconMap, frameIcon, laneSets),
    give: buildChipCards(giveNames, iconMap, frameIcon),
    recv: buildChipCards(recvNames, iconMap, frameIcon),
    maybe: buildChipCards(maybeNames, iconMap, frameIcon)
  }
}

function buildRankList ({ cacheData, e, uid, selfList, iconMap, frameIcon, keyword }) {
  let users = []
  lodash.forEach(cacheData, (userData, qq) => {
    if (`${qq}` === `${e.user_id}` || `${userData.uid}` === `${uid}` || !userData.tarot_card_state) {
      return
    }
    let user = buildRankUser({ qq, userData, selfList, iconMap, frameIcon, keyword })
    if (user) {
      users.push(user)
    }
  })

  return lodash.orderBy(users, [
    'tier',
    user => user.score + user.potential,
    'score'
  ], ['asc', 'desc', 'desc']).slice(0, MAX_RANK_USERS)
}

export async function RoleCard (e) {
  let rawMsg = e.original_msg || e.msg || ''
  let isMatch = /^#(喵喵)(月谕|月喻|越狱|幻想|幻境|剧诗|幻想真境剧诗)(圣牌|卡片|卡牌|塔罗牌|card|tarot)(收藏|收集)?$/.test(rawMsg)
  if (!Cfg.get('roleCard', false) && !isMatch) {
    return false
  }
  // 需要自身 ck 查询
  let roleCardData = await getRoleCardState(e)
  // 取 ck 失败时底层（genshin getSelfUid）已回复「尚未绑定Cookie」，这里不再重复提示
  if (!roleCardData) {
    return false
  }
  let { uid, tarotCardState: lvs } = roleCardData
  // 检查是否查询到了幻想真境剧诗信息
  if (!lvs) {
    e.reply(`暂未获得「月谕圣牌」收藏数据...`)
    return true
  }
  await saveRoleCardState(e, uid, lvs)
  return await Common.render('stat/role-card', {
    tarot_card_state: lvs,
    uid
  }, { e, scale: 1.2 })
}

export async function RoleCardExchange (e) {
  if (!e.group_id) {
    e.reply('「月谕圣牌交换」仅支持在群聊中查询。')
    return true
  }
  if (!Cfg.get('roleCard', false)) {
    return false
  }

  // 无论是否带卡名都需要查 ck 拿到自身收藏状态
  let roleCardData = await getRoleCardState(e)
  // 同上，未绑定 ck 的提示由底层统一发出
  if (!roleCardData) {
    return true
  }

  let { uid, tarotCardState } = roleCardData
  if (!tarotCardState) {
    e.reply('暂未获得「月谕圣牌」收藏数据...')
    return true
  }

  await saveRoleCardState(e, uid, tarotCardState)

  let selfList = getCardList(tarotCardState)
  if (selfList.length === 0) {
    e.reply('暂未获得「月谕圣牌」收藏数据...')
    return true
  }

  let cacheData = await getGroupRoleCardStates(e.group_id)
  let keyword = getExchangeCardName(e)
  let iconMap = buildCardIconMap(tarotCardState, cacheData)
  let frameIcon = getFrameIcon(selfList, iconMap)
  let users = buildRankList({
    cacheData,
    e,
    uid,
    selfList,
    iconMap,
    frameIcon,
    keyword
  })

  let ownedCount = selfList.filter(card => card.owned).length
  let extraCount = selfList.reduce((sum, card) => sum + Math.max(card.num - 1, 0), 0)
  let rankHint = ''
  if (users.length > 0) {
    rankHint = keyword
      ? `卡名「${keyword}」 · 本群 ${users.length} 位可匹配 · 最多展示 ${MAX_RANK_USERS} 人`
      : `本群 ${users.length} 位可匹配 · 最多展示 ${MAX_RANK_USERS} 人`
  }

  return await Common.render('stat/role-card-exchange', {
    uid,
    groupId: e.group_id,
    cardName: keyword,
    rankHint,
    frameIcon,
    self: {
      qq: e.user_id,
      uid,
      name: getSenderName(e),
      owned: ownedCount,
      total: tarotCardState.total_num || CARD_COUNT,
      extraCount,
      cards: buildSelfCards(selfList, frameIcon)
    },
    users
  }, { e, scale: 1.1 })
}
