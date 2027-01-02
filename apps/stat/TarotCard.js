import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { pathToFileURL } from 'node:url'
import lodash from 'lodash'
import { Cfg, Common, Data } from '#miao'
import { MysApi } from '#miao.models'
import { rootPath } from '#miao.path'

const tarotTempDir = path.join(rootPath, 'temp', 'tarot-card')
const iconCacheDir = path.join(tarotTempDir, 'icons')
const localIconDir = path.join(tarotTempDir, 'named-icons')
const localIconExts = ['.png', '.jpg', '.jpeg', '.webp']
const iconDownloads = new Map()
let iconCacheReady = null

const CARD_COUNT = 22
const MAX_RANK_USERS = 14
const tarotCardCacheKey = (groupId) => `miao:tarot-card:exchange:v3:${groupId}`
const legacyTarotCardCacheKey = (groupId) => `miao:role-card:exchange:v2:${groupId}`

// 注意：miao-plugin 的 App 注册会把正则转成字符串，路由正则不能带 i 等 flags。
export const tarotCardReg = /^#*(?:喵喵)*(?:(?:月谕|月喻)(?:圣牌|卡片|卡牌|塔罗牌|card|tarot)?|圣牌|(?:越狱|幻想|幻境|剧诗|幻想真境剧诗)(?:圣牌|卡片|卡牌|塔罗牌|card|tarot))(?:收藏|收集)?[ |0-9]*(?:数据)?$/
export const tarotCardExchangeReg = /^#*(?:喵喵)?(?:(?:月谕|月喻|越狱|幻想|幻境|剧诗|幻想真境剧诗)(?:圣牌|卡片|卡牌|塔罗牌|card|tarot)?|圣牌)(?:交换|互换|换牌)(?:\s*(.*))?$/

async function getTarotCardState (e) {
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

function getAtTargetQq (e) {
  if (!e.at || e.atBot) {
    return ''
  }
  let qq = String(e.at)
  if (!/^\d+$/.test(qq) || qq === String(e.user_id)) {
    return ''
  }
  return qq
}

function isTarotCardEnabled () {
  return Cfg.get('tarotCard', false) || Cfg.get('roleCard', false)
}

async function saveTarotCardState (e, uid, tarotCardState) {
  if (!e.group_id || !uid || !tarotCardState) {
    return
  }
  let cacheKey = tarotCardCacheKey(e.group_id)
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
  await redis.persist(legacyTarotCardCacheKey(e.group_id))
}

function parseCachedTarotCardStates (cacheData) {
  let ret = {}
  lodash.forEach(cacheData, (userData, qq) => {
    try {
      ret[qq] = JSON.parse(userData)
    } catch (err) {
      logger.warn(`月谕圣牌交换缓存解析失败：${qq}`)
    }
  })
  return ret
}

async function getGroupTarotCardStates (groupId) {
  let [legacyData, currentData] = await Promise.all([
    redis.hGetAll(legacyTarotCardCacheKey(groupId)),
    redis.hGetAll(tarotCardCacheKey(groupId))
  ])
  return {
    ...parseCachedTarotCardStates(legacyData),
    ...parseCachedTarotCardStates(currentData)
  }
}

function matchCardName (name, keyword) {
  if (!name || !keyword) {
    return false
  }
  return name === keyword || name.includes(keyword)
}

function getExchangeCardName (e) {
  let rawMsg = String(e.msg || e.original_msg || '').trim()
  let match = tarotCardExchangeReg.exec(rawMsg)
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

async function prepareTarotIconDirs () {
  if (iconCacheReady) return iconCacheReady

  iconCacheReady = Promise.all([
    fs.mkdir(iconCacheDir, { recursive: true }),
    fs.mkdir(localIconDir, { recursive: true })
  ])

  return iconCacheReady
}

function getIconCacheFile (url) {
  let ext = '.png'
  try {
    let urlExt = path.extname(new URL(url).pathname).toLowerCase()
    if (['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(urlExt)) {
      ext = urlExt
    }
  } catch (err) {}
  let hash = crypto.createHash('sha1').update(url).digest('hex')
  return path.join(iconCacheDir, `${hash}${ext}`)
}

async function findLocalCardIcon (name) {
  await prepareTarotIconDirs()
  let safeName = path.basename(String(name || '')).trim()
  if (!safeName) {
    return ''
  }
  for (let ext of localIconExts) {
    let file = path.join(localIconDir, `${safeName}${ext}`)
    try {
      let stat = await fs.stat(file)
      if (stat.isFile() && stat.size > 0) {
        return pathToFileURL(file).href
      }
    } catch (err) {}
  }
  return ''
}

async function ensureLocalIcon (url) {
  if (!url || !/^https?:\/\//i.test(url)) {
    return url || ''
  }

  await prepareTarotIconDirs()
  let file = getIconCacheFile(url)
  try {
    let stat = await fs.stat(file)
    if (stat.isFile() && stat.size > 0) {
      return pathToFileURL(file).href
    }
  } catch (err) {}

  if (iconDownloads.has(file)) {
    return iconDownloads.get(file)
  }

  let task = (async () => {
    try {
      let res = await fetch(url, { signal: AbortSignal.timeout(10000) })
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`)
      }
      let contentType = res.headers.get('content-type') || ''
      if (contentType.includes('text/html') || contentType.includes('application/json')) {
        throw new Error(`invalid content-type: ${contentType}`)
      }

      let buffer = Buffer.from(await res.arrayBuffer())
      if (buffer.length === 0) {
        throw new Error('empty image')
      }

      await fs.mkdir(iconCacheDir, { recursive: true })
      await fs.writeFile(file, buffer)
      return pathToFileURL(file).href
    } catch (err) {
      logger.warn(`月谕圣牌图片缓存失败，回退远程地址：${err?.message || err}`)
      return url
    } finally {
      iconDownloads.delete(file)
    }
  })()

  iconDownloads.set(file, task)
  return task
}

async function localizeCardIcons ({ selfList, iconMap }) {
  let urls = lodash.uniq([
    ...selfList.map(card => card.icon),
    ...lodash.values(iconMap)
  ].filter(Boolean))

  let localized = new Map(await Promise.all(urls.map(async url => [url, await ensureLocalIcon(url)])))
  let localize = url => localized.get(url) || url || ''

  return {
    selfList: selfList.map(card => ({ ...card, icon: localize(card.icon) })),
    iconMap: lodash.mapValues(iconMap, localize)
  }
}

function cardView (name, icon, options = {}) {
  return {
    name,
    icon: icon || '',
    cls: options.cls || '',
    badge: options.badge || 0,
    placeholder: !!options.placeholder,
    title: options.title || name
  }
}

function buildChipCards (names, iconMap) {
  return names.map(name => cardView(name, iconMap[name]))
}

function buildSelfCards (selfList, iconMap = {}) {
  return selfList.map((card) => {
    let icon = card.icon || iconMap[card.name] || ''
    if (card.owned) {
      return cardView(card.name, icon, {
        badge: card.num > 1 ? card.num : 0,
        cls: card.num > 1 ? 'extra' : '',
        title: `${card.name} · ${card.num} 张`
      })
    }
    return cardView(card.name, icon, {
      placeholder: true,
      title: `${card.name} · 未获得`
    })
  })
}

function buildRankCards (selfList, otherMap, iconMap, laneSets) {
  return selfList.map((selfCard) => {
    let name = selfCard.name
    let otherCard = otherMap[name]
    let otherOwned = !!otherCard?.owned
    let icon = iconMap[name] || otherCard?.icon || ''

    if (!otherOwned) {
      return cardView(name, icon, {
        placeholder: true,
        cls: laneSets.give.has(name) ? 'give' : '',
        title: laneSets.give.has(name) ? `${name} · 可换出` : `${name} · 未获得`
      })
    }

    if (!selfCard.owned) {
      if (otherCard.num > 1) {
        return cardView(name, icon, {
          badge: otherCard.num,
          cls: 'recv',
          title: `${name} · 可换入 · 持有 ${otherCard.num} 张`
        })
      }
      return cardView(name, icon, {
        cls: 'maybe',
        title: `${name} · 互补可能`
      })
    }

    if (otherCard.num > 1) {
      return cardView(name, icon, {
        badge: otherCard.num,
        cls: 'extra',
        title: `${name} · 持有 ${otherCard.num} 张`
      })
    }

    return cardView(name, icon, { title: name })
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

function buildRankUser ({ qq, userData, selfList, iconMap, keyword }) {
  let otherList = getCardList(userData.tarot_card_state)
  let otherMap = lodash.keyBy(otherList, 'name')
  let ownedCount = otherList.filter(card => card.owned).length
  let totalCount = Number(userData.tarot_card_state?.total_num) || otherList.length || CARD_COUNT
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
  let tierText = {
    1: '双向互换',
    2: '互补可能',
    4: '可换出'
  }[tier]
  if (tier === 3) {
    tierText = recvNames.length ? '可换入' : '互补可能'
  }

  return {
    qq,
    uid: userData.uid || '',
    name: userData.name || qq,
    owned: ownedCount,
    total: totalCount,
    tier,
    tierClass: `t${tier}`,
    tierText,
    score: giveNames.length + recvNames.length,
    potential: maybeNames.length,
    cards: buildRankCards(selfList, otherMap, iconMap, laneSets),
    give: buildChipCards(giveNames, iconMap),
    recv: buildChipCards(recvNames, iconMap),
    maybe: buildChipCards(maybeNames, iconMap)
  }
}

function buildRankList ({ cacheData, e, selfQq, uid, selfList, iconMap, keyword, onlyQq = '' }) {
  let excludeQq = String(selfQq || e.user_id)
  let focusQq = onlyQq ? String(onlyQq) : ''
  let users = []
  lodash.forEach(cacheData, (userData, qq) => {
    if (focusQq && `${qq}` !== focusQq) {
      return
    }
    if (`${qq}` === excludeQq || `${userData.uid}` === `${uid}` || !userData.tarot_card_state) {
      return
    }
    let user = buildRankUser({ qq, userData, selfList, iconMap, keyword })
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

async function renderExchangeView (e, {
  viewQq,
  viewName,
  uid,
  tarotCardState,
  cacheData,
  keyword = '',
  focusQq = '',
  focusName = ''
}) {
  let selfList = getCardList(tarotCardState)
  if (selfList.length === 0) {
    e.reply('暂未获得「月谕圣牌」收藏数据...')
    return true
  }

  let iconMap = buildCardIconMap(tarotCardState, cacheData)
  for (let card of selfList) {
    if (!iconMap[card.name]) {
      iconMap[card.name] = await findLocalCardIcon(card.name)
    }
  }
  let localizedIcons = await localizeCardIcons({ selfList, iconMap })
  selfList = localizedIcons.selfList
  iconMap = localizedIcons.iconMap

  let users = buildRankList({
    cacheData,
    e,
    selfQq: viewQq,
    uid,
    selfList,
    iconMap,
    keyword,
    onlyQq: focusQq
  })

  let ownedCount = selfList.filter(card => card.owned).length
  let extraCount = selfList.reduce((sum, card) => sum + Math.max(card.num - 1, 0), 0)
  let rankHint = ''
  if (focusQq) {
    rankHint = keyword ? `卡名「${keyword}」` : ''
  } else if (users.length > 0) {
    rankHint = keyword
      ? `卡名「${keyword}」 · 本群 ${users.length} 位可匹配 · 最多展示 ${MAX_RANK_USERS} 人`
      : `本群 ${users.length} 位可匹配 · 最多展示 ${MAX_RANK_USERS} 人`
  }

  return await Common.render('stat/tarot-card-exchange', {
    uid,
    groupId: e.group_id,
    cardName: keyword,
    rankHint,
    focusName,
    self: {
      qq: viewQq,
      uid,
      name: viewName,
      owned: ownedCount,
      total: tarotCardState.total_num || CARD_COUNT,
      extraCount,
      cards: buildSelfCards(selfList, iconMap)
    },
    users
  }, { e, scale: 1.1 })
}

export async function TarotCard (e) {
  let rawMsg = String(e.msg || e.original_msg || '')
  if (!isTarotCardEnabled() && !tarotCardReg.test(rawMsg)) {
    return false
  }

  let targetQq = getAtTargetQq(e)
  if (targetQq) {
    if (!e.group_id) {
      e.reply('「月谕圣牌」仅支持在群聊中查询群友记录。')
      return true
    }
    let groupCache = await getGroupTarotCardStates(e.group_id)
    let targetData = groupCache[targetQq]
    if (!targetData?.tarot_card_state) {
      e.reply('未找到该群友的「月谕圣牌」记录，请提醒 TA 先在本群发送 #月谕圣牌。')
      return true
    }
    return await Common.render('stat/tarot-card', {
      tarot_card_state: targetData.tarot_card_state,
      uid: targetData.uid
    }, { e, scale: 1.2 })
  }

  // 需要自身 ck 查询
  let tarotCardData = await getTarotCardState(e)
  // 取 ck 失败时底层（genshin getSelfUid）已回复「尚未绑定Cookie」，这里不再重复提示
  if (!tarotCardData) {
    return false
  }
  let { uid, tarotCardState: lvs } = tarotCardData
  // 检查是否查询到了幻想真境剧诗信息
  if (!lvs) {
    e.reply(`暂未获得「月谕圣牌」收藏数据...`)
    return true
  }
  await saveTarotCardState(e, uid, lvs)
  return await Common.render('stat/tarot-card', {
    tarot_card_state: lvs,
    uid
  }, { e, scale: 1.2 })
}

export async function TarotCardExchange (e) {
  if (!e.group_id) {
    e.reply('「月谕圣牌交换」仅支持在群聊中查询。')
    return true
  }
  if (!isTarotCardEnabled()) {
    return false
  }

  let keyword = getExchangeCardName(e)
  let targetQq = getAtTargetQq(e)

  if (targetQq) {
    let groupCache = await getGroupTarotCardStates(e.group_id)
    let targetData = groupCache[targetQq]
    if (!targetData?.tarot_card_state) {
      e.reply('未找到该群友的「月谕圣牌」记录，请提醒 TA 先在本群发送 #月谕圣牌 或 #圣牌交换。')
      return true
    }

    let selfData = groupCache[String(e.user_id)]
    if (!selfData?.tarot_card_state) {
      e.reply('未找到你的「月谕圣牌」记录，请先在本群发送 #月谕圣牌 或 #圣牌交换。')
      return true
    }

    return await renderExchangeView(e, {
      viewQq: e.user_id,
      viewName: getSenderName(e),
      uid: selfData.uid,
      tarotCardState: selfData.tarot_card_state,
      cacheData: groupCache,
      keyword,
      focusQq: targetQq,
      focusName: targetData.name || `QQ ${targetQq}`
    })
  }

  // 无论是否带卡名都需要查 ck 拿到自身收藏状态
  let tarotCardData = await getTarotCardState(e)
  // 同上，未绑定 ck 的提示由底层统一发出
  if (!tarotCardData) {
    return true
  }

  let { uid, tarotCardState } = tarotCardData
  if (!tarotCardState) {
    e.reply('暂未获得「月谕圣牌」收藏数据...')
    return true
  }

  await saveTarotCardState(e, uid, tarotCardState)
  let cacheData = await getGroupTarotCardStates(e.group_id)

  return await renderExchangeView(e, {
    viewQq: e.user_id,
    viewName: getSenderName(e),
    uid,
    tarotCardState,
    cacheData,
    keyword
  })
}
