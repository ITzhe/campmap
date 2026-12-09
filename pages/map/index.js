// pages/map/index.js — 地图首页逻辑
const config = require('../../utils/config');
const api = require('../../utils/api');
const util = require('../../utils/util');

Page({
  data: {
    // 状态栏高度 (px)
    statusBarHeight: 20,
    // 顶部栏总高度 (statusBar + 导航栏)
    topbarHeight: 64,

    // 地图状态
    latitude: 36.0671,
    longitude: 120.3826,
    scale: 11,
    cityName: '定位中...',
    showLocation: true,

    // 营地数据
    camps: [],
    markers: [],

    // 底部卡片
    showBottomCard: false,
    selectedCamp: null,
    selectedCampName: '',
    selectedCampDist: 0,
    bottomCardTags: [],

    // 天气信息
    weatherInfo: '',
    weatherLoading: false,

    // 筛选
    filterVisible: false,
    filters: { fee: 'all', park: [], fac: [], overnight: 0 },
    filterCount: 0,
    filterSummaryText: '',
    filteredCount: 0,

    // 积分
    userPoints: 0,
    showPointsModal: false,

    // 状态
    loadingCamps: false,
    campCount: 0,
    // 加载异常信息 (显示在地图上, 便于线上定位问题)
    loadError: '',

    // 搜索面板
    searchPanelVisible: false,
    searchKeyword: '',
    searchResults: [],
    searchSearching: false,
    searchSearched: false,
    searchHistory: []
  },

  // 防抖定时器
  _reloadTimer: null,
  _firstLoad: true,

  onLoad() {
    // 获取状态栏高度
    let sbh = 20;
    try {
      if (wx.getWindowInfo) {
        sbh = wx.getWindowInfo().statusBarHeight;
      } else {
        sbh = wx.getSystemInfoSync().statusBarHeight;
      }
    } catch (e) {}

    // 读取用户设置的默认缩放级别
    let defaultScale = 11;
    try {
      const settings = wx.getStorageSync('camp_settings') || {};
      if (typeof settings.zoomIndex === 'number') {
        const zoomMap = [6, 11, 14, 17]; // 低/中/高/超高
        defaultScale = zoomMap[settings.zoomIndex] || 11;
      }
    } catch (e) {}

    const app = getApp();
    try {
      const center = (app.globalData && app.globalData.cityCenter) || config.CITY_CENTER;
      this.setData({
        statusBarHeight: sbh,
        topbarHeight: sbh + 44,
        latitude: center.latitude,
        longitude: center.longitude,
        scale: defaultScale,
        cityName: (app.globalData && app.globalData.cityName) || config.CITY_NAME,
        userPoints: app.globalData ? app.globalData.points : 0
      });
    } catch (e) {
      // 初始化异常也要显示出来, 否则线上只会看到一张空地图
      this.setData({ loadError: '初始化异常：' + (e && e.message ? e.message : String(e)) });
    }

    // 立即用默认中心加载营地 (不等待定位)
    this.loadCamps();

    // 加载搜索历史
    try {
      const h = wx.getStorageSync('camp_search_history');
      if (h) this.setData({ searchHistory: h });
    } catch (e) {}

    // 异步定位, 成功后刷新 (用 try-catch 防止任何错误中断页面生命周期)
    try {
      this.tryLocate();
    } catch (e) {
      console.error('[map] tryLocate 异常:', e.message);
      this.setData({ cityName: '青岛' });
    }
  },

  onShow() {
    const app = getApp();
    const userData = util.getUserState();
    app.globalData.points = userData.points;
    this.setData({ userPoints: userData.points });

    // 从城市选择页返回时，更新地图中心和城市名
    if (app.globalData.cityChanged) {
      app.globalData.cityChanged = false;
      this.setData({
        latitude: app.globalData.cityCenter.latitude,
        longitude: app.globalData.cityCenter.longitude,
        cityName: app.globalData.cityName,
        scale: 11
      });
      // 换了城市, 之前选中的营地必须收起
      this.clearSelectedCamp();
      this.loadCamps();
    }

    // 从搜索页返回时，聚焦到选中的营地
    if (app.globalData.mapFocus) {
      const focus = app.globalData.mapFocus;
      app.globalData.mapFocus = null;
      this.setData({
        latitude: focus.latitude,
        longitude: focus.longitude,
        scale: 15
      });
      this.loadCamps();
      // 延迟跳转详情页
      if (focus.spotCode) {
        setTimeout(() => {
          wx.navigateTo({ url: '/pages/detail/index?spotCode=' + focus.spotCode });
        }, 500);
      }
    }

    // 如果有筛选变化，重新加载
    if (JSON.stringify(app.globalData.filters) !== JSON.stringify(this.data.filters)) {
      this.setData({ filters: app.globalData.filters });
      this.applyFilters();
    }

    // 从线路规划页跳回时，展示选中营地的底部卡片
    if (app.globalData.pendingCampFocus && app.globalData.selectedCamp) {
      const camp = app.globalData.selectedCamp;
      app.globalData.pendingCampFocus = false;
      const dist = util.distance(
        camp.latitude, camp.longitude,
        this.data.latitude, this.data.longitude
      );
      const tagConfigs = [
        { key: 'parking_status', label: camp.parking_status == 0 ? '免费' : '收费', always: true },
        { key: 'toilet_status', label: '厕所' },
        { key: 'water_status', label: '接水' },
        { key: 'power_status', label: '市电' },
        { key: 'grocery_status', label: '买菜' },
        { key: 'rv_friendly', label: '房车' }
      ];
      const tags = tagConfigs.filter(t => t.always || Number(camp[t.key]) > 0).map(t => ({
        label: t.label,
        on: true
      }));
      this.setData({
        showBottomCard: true,
        selectedCamp: camp,
        selectedCampName: util.cleanDisplayName(camp.name, camp.address),
        selectedCampDist: camp.distance || dist,
        bottomCardTags: tags,
        weatherInfo: '',
        weatherLoading: true
      });

      // 获取营地天气信息
      this.fetchWeather(camp.latitude, camp.longitude);
    }
  },

  // ============ 异步定位 (不阻塞营地加载) ============
  tryLocate() {
    // 先检查是否已有定位授权
    wx.getSetting({
      success: (settingRes) => {
        const auth = settingRes.authSetting || {};
        if (auth['scope.userLocation'] === false) {
          // 用户曾拒绝授权，静默使用默认城市（页面加载时不弹窗打扰）
          console.log('[map] 定位授权曾被拒绝, 使用默认城市');
          this.setData({ cityName: '青岛' });
          return;
        }
        // 未授权或已授权, 都尝试 getLocation
        this.doGetLocation(false);
      },
      fail: () => {
        // getSetting 失败, 直接尝试定位
        this.doGetLocation(false);
      }
    });
  },

  // ============ 执行定位 ============
  // showTip: 是否在失败时显示引导弹窗（手动点击定位按钮时传 true）
  doGetLocation(showTip) {
    const self = this;
    wx.getLocation({
      type: 'gcj02',
      success: (res) => {
        const app = getApp();
        const cityName = util.getNearestCity(res.latitude, res.longitude);
        app.globalData.cityCenter = {
          latitude: res.latitude,
          longitude: res.longitude
        };
        app.globalData.cityName = cityName;
        this.setData({
          latitude: res.latitude,
          longitude: res.longitude,
          scale: showTip ? 13 : 12,  // 手动定位时放大一点
          cityName: cityName
        });
        // 重新定位/切城市后, 收起上一次选中的营地卡片
        this.clearSelectedCamp();
        // 定位成功后, 用新坐标重新加载营地
        this._needReload = true;
        this.loadCamps();

        if (showTip) {
          util.showToast('已定位到 ' + cityName);
        }
      },
      fail: (err) => {
        const errMsg = err.errMsg || '';
        console.log('[map] 定位失败:', errMsg);
        this.setData({ cityName: '青岛' });

        if (showTip) {
          // 手动点击定位时失败，显示引导
          if (errMsg.indexOf('auth deny') >= 0 || errMsg.indexOf('authorize') >= 0) {
            wx.showModal({
              title: '需要定位权限',
              content: '请在设置中开启位置权限，以便查看附近的露营地',
              confirmText: '去设置',
              success: (modalRes) => {
                if (modalRes.confirm) {
                  wx.openSetting();
                }
              }
            });
          } else {
            wx.showToast({ title: '定位失败，请检查位置服务', icon: 'none' });
          }
        }
      }
    });
  },

  // ============ 计算当前地图可见范围 ============
  getMapBounds() {
    const lat = this.data.latitude;
    const lng = this.data.longitude;
    // 根据缩放级别计算搜索半径 (度)
    // 增大搜索范围: scale越小(视野越大)半径越大
    const scale = this.data.scale || 11;
    // 每级缩放对应大约2倍的视野范围
    // scale 11 -> ~1.5度 (~166km), scale 12 -> ~0.8度 (~88km)
    // scale 13 -> ~0.4度 (~44km), scale 14 -> ~0.2度 (~22km)
    const radiusDeg = Math.max(0.15, 3.0 / Math.pow(2, scale - 9));
    const cosLat = Math.cos(lat * Math.PI / 180) || 0.01;
    return {
      minLat: lat - radiusDeg,
      maxLat: lat + radiusDeg,
      minLng: lng - radiusDeg / cosLat,
      maxLng: lng + radiusDeg / cosLat
    };
  },

  // ============ 加载营地数据 (unified_spots 单表) ============
  async loadCamps() {
    // 只要是重新加载视野(切换城市/重新定位/拖动地图), 就收起旧的营地卡片
    // 放在最前面, 避免被后续逻辑或异步回调重新显示
    this.clearSelectedCamp();

    // 如果正在加载, 标记需要重新加载
    if (this.data.loadingCamps) {
      this._needReload = true;
      return;
    }
    this._needReload = false;
    this.setData({ loadingCamps: true });

    const bounds = this.getMapBounds();

    util.showLoading('加载营地...');

    let loadErr = '';
    try {
      // 从 unified_spots 单表查询（数据已由 Python 脚本预合并）
      const allCamps = await api.fetchCampsites(this.data.filters, bounds, 5000);

      this.setData({
        camps: allCamps,
        campCount: allCamps.length
      });
      // 加载后应用当前筛选条件（修复拖动地图后筛选失效的 bug）
      this.applyFilters();

      if (allCamps.length === 0) {
        loadErr = '当前区域暂无营地数据';
      }
    } catch (e) {
      const msg = (e && e.message) ? e.message : String(e);
      console.error('[map] loadCamps 异常:', msg);
      loadErr = '加载失败：' + msg;
    }

    // 先关掉 loading 再提示，否则 toast 会被 loading 遮罩盖住（线上会变成"无任何提示"）
    util.hideLoading();
    this.setData({ loadingCamps: false, loadError: loadErr });
    if (loadErr) util.showToast(loadErr);

    // 如果在加载期间有新的定位完成, 重新加载一次
    if (this._needReload) {
      this._needReload = false;
      this.loadCamps();
    }
  },

  // ============ 关闭加载异常提示 ============
  dismissLoadError() {
    this.setData({ loadError: '' });
  },

  // ============ 构建地图标记 ============
  buildMarkers(camps) {
    // marker.id 就是这份列表的下标, 点击时必须从同一份列表取, 否则筛选后会对错营地
    this._displayCamps = camps;
    const markers = camps.map((c, idx) => {
      const isFree = c.parking_status == 0;
      let iconPath = '/assets/markers/free.png';
      if (!isFree) iconPath = '/assets/markers/paid.png';

      return {
        id: idx,
        latitude: c.latitude,
        longitude: c.longitude,
        iconPath: iconPath,
        width: 32,
        height: 36,
        anchor: { x: 0.5, y: 1 }
      };
    });
    this.setData({ markers, filteredCount: camps.length });
  },

  // ============ 标记点击 ============
  onMarkerTap(e) {
    const markerId = e.markerId;
    // 与 buildMarkers 使用同一份列表, 避免筛选后下标错位
    const list = this._displayCamps || this.data.camps;
    const camp = list[markerId];
    if (!camp) return;

    const dist = util.distance(
      camp.latitude, camp.longitude,
      this.data.latitude, this.data.longitude
    );

    // 构建标签 (只显示已开启的设施)
    const tagConfigs = [
      { key: 'parking_status', label: camp.parking_status == 0 ? '免费' : '收费', always: true },
      { key: 'toilet_status', label: '厕所' },
      { key: 'water_status', label: '接水' },
      { key: 'power_status', label: '市电' },
      { key: 'charging_status', label: '充电' },
      { key: 'rv_friendly', label: '房车' },
      { key: 'grocery_status', label: '买菜' },
      { key: 'tent_friendly', label: '帐篷' }
    ];

    const tags = tagConfigs.filter(t => t.always || Number(camp[t.key]) > 0).map(t => ({
      label: t.label,
      on: true
    }));

    this.setData({
      showBottomCard: true,
      selectedCamp: camp,
      selectedCampName: util.cleanDisplayName(camp.name, camp.address),
      selectedCampDist: dist,
      bottomCardTags: tags,
      weatherInfo: '',
      weatherLoading: true
    });

    // 获取营地天气信息
    this.fetchWeather(camp.latitude, camp.longitude);
  },

  // ============ 获取天气信息 (腾讯地图天气API) ============
  fetchWeather(lat, lng) {
    const key = config.MAP_KEY || '';
    if (!key) {
      this.setData({ weatherInfo: '', weatherLoading: false });
      return;
    }

    wx.request({
      url: 'https://apis.map.qq.com/ws/weather/v1/',
      data: {
        key: key,
        location: lat + ',' + lng,
        type: 'now'
      },
      method: 'GET',
      success: (res) => {
        if (res.data && res.data.status === 0 && res.data.result &&
            res.data.result.realtime && res.data.result.realtime.length > 0) {
          const rt = res.data.result.realtime[0];
          const info = rt.infos || {};
          const weather = info.weather || '';
          const temp = (info.temperature !== undefined && info.temperature !== null) ? info.temperature + '°' : '';
          const windDir = info.wind_direction || '';
          const windPower = info.wind_power_v2 || info.wind_power || '';
          const humidity = (info.humidity !== undefined && info.humidity !== null) ? info.humidity + '%' : '';

          const emoji = this.getWeatherEmoji(weather);
          const parts = [];
          if (temp) parts.push(temp);
          if (weather) parts.push(weather);
          if (windDir && windPower) parts.push(windDir + ' ' + windPower);
          if (humidity) parts.push('湿度' + humidity);

          this.setData({
            weatherInfo: emoji + ' ' + parts.join(' · '),
            weatherLoading: false
          });
        } else {
          this.setData({ weatherInfo: '', weatherLoading: false });
        }
      },
      fail: () => {
        this.setData({ weatherInfo: '', weatherLoading: false });
      }
    });
  },

  // 天气描述转 emoji
  getWeatherEmoji(weather) {
    const emojiMap = {
      '晴': '☀️',
      '多云': '⛅',
      '阴': '☁️',
      '阵雨': '🌦',
      '雷阵雨': '⛈',
      '小雨': '🌦',
      '中雨': '🌧',
      '大雨': '🌧',
      '暴雨': '⛈',
      '小雪': '🌨',
      '中雪': '🌨',
      '大雪': '❄️',
      '暴雪': '❄️',
      '雨夹雪': '🌨',
      '雾': '🌫',
      '霾': '🌫',
      '沙尘': '🌪',
      '浮尘': '🌫',
      '扬沙': '🌫'
    };
    for (const key in emojiMap) {
      if (weather.indexOf(key) > -1) return emojiMap[key];
    }
    return '🌡';
  },

  closeBottomCard() {
    this.clearSelectedCamp();
  },

  // 收起底部营地卡片
  clearSelectedCamp() {
    this.setData({
      showBottomCard: false,
      selectedCamp: null,
      selectedCampName: '',
      bottomCardTags: [],
      weatherInfo: '',
      weatherLoading: false
    });
  },

  // ============ 查看详情 (推广期免费, 无积分限制) ============
  viewDetail() {
    const camp = this.data.selectedCamp;
    if (!camp) return;

    // 保存选中营地到全局
    const app = getApp();
    app.globalData.selectedCamp = camp;

    // 传递 source 参数，详情页据此选择查询哪个表
    const source = camp.source || 'anying';
    wx.navigateTo({
      url: `/pages/detail/index?spot_code=${camp.spot_code}&source=${source}`
    });
  },

  // ============ 积分不足弹窗 ============
  closePointsModal() {
    this.setData({ showPointsModal: false });
  },

  onModalCheckin() {
    const result = util.doCheckin();
    if (result.success) {
      const app = getApp();
      app.globalData.points = result.points;
      app.globalData.streak = result.streak;
      this.setData({
        showPointsModal: false,
        userPoints: result.points
      });
      util.showToast('签到成功 +10 积分');
      setTimeout(() => this.viewDetail(), 800);
    } else {
      util.showToast(result.msg);
    }
  },

  // ============ 筛选弹窗 ============
  openFilter() {
    this.setData({ filterVisible: true });
  },

  onFilterClose() {
    this.setData({ filterVisible: false });
  },

  onFilterConfirm(e) {
    const filters = e.detail.filters;
    const count = e.detail.count;
    this.setData({
      filters,
      filterVisible: false,
      filterCount: count
    });

    const app = getApp();
    app.globalData.filters = filters;

    if (count > 0) {
      let parts = [];
      if (filters.fee !== 'all') parts.push(filters.fee == '0' ? '免费' : '收费');
      filters.park.forEach(k => parts.push(config.FAC_LABELS[k]));
      filters.fac.forEach(k => parts.push('有' + config.FAC_LABELS[k]));
      if (filters.overnight && Number(filters.overnight) > 0) {
        parts.push('过夜≥' + filters.overnight + '分');
      }
      this.setData({ filterSummaryText: parts.join(' · ') });
    }

    this.applyFilters();
  },

  onFilterReset() {
    this.setData({
      filters: { fee: 'all', park: [], fac: [], overnight: 0 },
      filterCount: 0,
      filterSummaryText: ''
    });
    const app = getApp();
    app.globalData.filters = { fee: 'all', park: [], fac: [], overnight: 0 };
    this.loadCamps();
  },

  // ============ 本地筛选 ============
  applyFilters() {
    const f = this.data.filters;
    let list = this.data.camps;

    list = list.filter(c => {
      if (f.fee !== 'all' && c.parking_status != f.fee) return false;
      if (f.park.length && !f.park.every(k => c[k] == 1)) return false;
      if (f.fac.length && !f.fac.every(k => c[k] == 1)) return false;
      if (f.overnight && Number(f.overnight) > 0) {
        const score = Number(c.overnight_score) || 0;
        if (score < Number(f.overnight)) return false;
      }
      return true;
    });

    this.buildMarkers(list);
    this.setData({ filteredCount: list.length });
  },

  clearFilters() {
    this.setData({
      filters: { fee: 'all', park: [], fac: [], overnight: 0 },
      filterCount: 0,
      filterSummaryText: ''
    });
    const app = getApp();
    app.globalData.filters = { fee: 'all', park: [], fac: [], overnight: 0 };
    this.loadCamps();
  },

  // ============ 定位 ============
  locateMe() {
    this.doGetLocation(true);
  },

  // ============ 地图区域变化 (拖动/缩放后重新加载) ============
  onRegionChange(e) {
    if (e.type !== 'end') return;

    // 兼容不同 SDK 版本: causedBy 可能在 e 或 e.detail 上
    const causedBy = e.causedBy || (e.detail && e.detail.causedBy) || '';

    // 尝试从事件中获取坐标 (部分 SDK 版本不提供)
    const detail = e.detail || {};
    if (detail.latitude !== undefined && detail.latitude !== null) {
      this.setData({
        latitude: detail.latitude,
        longitude: detail.longitude,
        scale: detail.scale || this.data.scale
      });
    }

    // 拖动、缩放、手势结束后重新加载（防抖 1.5 秒）
    if (causedBy === 'drag' || causedBy === 'scale' || causedBy === 'gesture') {
      if (this._reloadTimer) clearTimeout(this._reloadTimer);
      this._reloadTimer = setTimeout(() => {
        this.updateCenterAndLoad();
      }, 1500);
    }
  },

  // ============ 获取地图中心坐标并重新加载 ============
  updateCenterAndLoad() {
    const mapCtx = wx.createMapContext('campMap', this);
    mapCtx.getCenterLocation({
      success: (res) => {
        this.setData({
          latitude: res.latitude,
          longitude: res.longitude
        });
        this.loadCamps();
      },
      fail: () => {
        // 获取中心失败时直接用当前 data 中的坐标加载
        this.loadCamps();
      }
    });
  },

  // ============ 城市选择 ============
  onCityTap() {
    wx.navigateTo({ url: '/pages/city-picker/index' });
  },

  //Search tap
  onSearchTap() {
    this.setData({ searchPanelVisible: true });
  },

  closeSearchPanel() {
    this.setData({
      searchPanelVisible: false,
      searchSearched: false,
      searchResults: [],
      searchKeyword: ''
    });
  },

  onSearchInput(e) {
    this.setData({ searchKeyword: e.detail.value });
  },

  clearSearchInput() {
    this.setData({ searchKeyword: '', searchSearched: false, searchResults: [] });
  },

  doSearch() {
    const kw = (this.data.searchKeyword || '').trim();
    if (!kw) {
      util.showToast('请输入搜索关键词');
      return;
    }

    // 保存历史
    let h = this.data.searchHistory.filter(k => k !== kw);
    h.unshift(kw);
    h = h.slice(0, 10);
    this.setData({ searchHistory: h, searchSearching: true, searchSearched: true, searchResults: [] });
    try { wx.setStorageSync('camp_search_history', h); } catch (e) {}

    // 从 unified_spots 单表搜索
    api.searchCamps(kw).then(results => {
      const allResults = results.map(c => ({
        ...c,
        isFree: c.parking_status === 0,
        cleanName: util.cleanDisplayName(c.name, c.address),
        tags: this._buildSearchTags(c)
      }));
      this.setData({ searchResults: allResults });
    }).catch(() => {
      util.showToast('搜索失败');
    }).then(() => {
      this.setData({ searchSearching: false });
    });
  },

  _buildSearchTags(c) {
    const tags = [];
    if (c.toilet_status) tags.push('🚻');
    if (c.water_status) tags.push('💧');
    if (c.power_status) tags.push('🔌');
    if (c.charging_status) tags.push('🔋');
    if (c.rv_friendly) tags.push('🚐');
    if (c.tent_friendly) tags.push('⛺');
    return tags.join(' ');
  },

  onTapHistory(e) {
    const kw = e.currentTarget.dataset.kw;
    this.setData({ searchKeyword: kw });
    this.doSearch();
  },

  clearSearchHistory() {
    wx.showModal({
      title: '提示', content: '清除搜索历史？', confirmColor: '#2d6a4f',
      success: (res) => {
        if (res.confirm) {
          this.setData({ searchHistory: [] });
          try { wx.removeStorageSync('camp_search_history'); } catch (e) {}
        }
      }
    });
  },

  onTapSearchResult(e) {
    const spot = e.currentTarget.dataset.spot;
    this.setData({ searchPanelVisible: false });
    // 搜索定位后, 收起之前选中的营地卡片
    this.clearSelectedCamp();
    // 聚焦地图到该营地
    this.setData({
      latitude: spot.latitude,
      longitude: spot.longitude,
      scale: 15
    });
    this.loadCamps();
    // 跳转详情，传递 source 参数
    const source = spot.source || 'anying';
    setTimeout(() => {
      wx.navigateTo({ url: '/pages/detail/index?spot_code=' + spot.spot_code + '&source=' + source });
    }, 300);
  },

  // ============ 跳转营地录入 ============
  goSubmit() {
    wx.navigateTo({ url: '/pages/submit/index' });
  }
});