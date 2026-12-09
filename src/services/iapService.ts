import Constants from 'expo-constants';
import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import sessionService from './sessionService';
import { paywallLog, describeError } from './paywallLog';

export type IAPPackage = import('react-native-purchases').PurchasesPackage;
type PurchasesOffering = import('react-native-purchases').PurchasesOffering;
type CustomerInfo = import('react-native-purchases').CustomerInfo;

const REVENUECAT_IOS_API_KEY =
  process.env.EXPO_PUBLIC_REVENUECAT_IOS_API_KEY?.trim() ?? '';
const REVENUECAT_ANDROID_API_KEY =
  process.env.EXPO_PUBLIC_REVENUECAT_ANDROID_API_KEY?.trim() ?? '';

function isExpoGo(): boolean {
  return Constants.appOwnership === 'expo';
}

function getPurchasesModule(): typeof import('react-native-purchases') | null {
  if (isExpoGo()) return null;
  try {
    return require('react-native-purchases') as typeof import('react-native-purchases');
  } catch {
    return null;
  }
}

/** Production Android keys start with goog_. Test keys (test_) must not be used in release builds. */
function hasAndroidProductionKey(): boolean {
  return (
    REVENUECAT_ANDROID_API_KEY.startsWith('goog_') &&
    !REVENUECAT_ANDROID_API_KEY.includes('REPLACE')
  );
}

function hasIosKey(): boolean {
  return Boolean(REVENUECAT_IOS_API_KEY) && !REVENUECAT_IOS_API_KEY.includes('REPLACE');
}

/** Whether RevenueCat should be initialized on this platform. */
export function isPurchasesEnabled(): boolean {
  if (isExpoGo()) return false;
  if (Platform.OS === 'android') {
    return hasAndroidProductionKey();
  }
  return hasIosKey();
}

// What unlocks the app. Access is granted when ANY of these is active:
// - one of the RevenueCat entitlements below ('Nayl Pro' is the live one in the
//   RevenueCat project; 'pro' is kept as a legacy safety net), or
// - one of the Nayl Pro subscription products below appears in activeSubscriptions
//   (covers a purchase that Apple has confirmed before RevenueCat maps it to an entitlement).
// Nothing else counts as access: no cache, no "any entitlement" shortcut.
export const PRO_ENTITLEMENT_IDS = ['Nayl Pro', 'pro'] as const;
export const PRO_PRODUCT_IDS = ['nayl_pro_weekly', 'nayl_pro_monthly', 'nayl_pro_yearly'] as const;
/** @deprecated Kept for older imports; the live entitlement is 'Nayl Pro'. Use PRO_ENTITLEMENT_IDS. */
export const PRO_ENTITLEMENT_ID = PRO_ENTITLEMENT_IDS[0];
const SUBSCRIPTION_STATUS_BASE = '@nayl_is_pro';

async function getSubscriptionStorageKey(): Promise<string> {
  const hasUser = await sessionService.hasUser();
  if (!hasUser) {
    return SUBSCRIPTION_STATUS_BASE;
  }
  return sessionService.getUserStorageKey(SUBSCRIPTION_STATUS_BASE);
}

/** Store product ids can carry a base plan suffix on Android ("nayl_pro_yearly:annual"). */
function isProProductId(productId: string): boolean {
  const base = productId.split(':')[0];
  return (PRO_PRODUCT_IDS as readonly string[]).includes(base);
}

function activeProEntitlement(customerInfo: CustomerInfo) {
  for (const id of PRO_ENTITLEMENT_IDS) {
    const entitlement = customerInfo.entitlements.active[id];
    if (entitlement?.isActive === true) return entitlement;
  }
  return undefined;
}

function hasProAccess(customerInfo: CustomerInfo): boolean {
  if (activeProEntitlement(customerInfo)) return true;
  return (customerInfo.activeSubscriptions ?? []).some(isProProductId);
}

/** What the paywall logs about a CustomerInfo: enough to see why access was (not) granted. */
function describeCustomerInfo(customerInfo: CustomerInfo): Record<string, unknown> {
  const pro = activeProEntitlement(customerInfo);
  return {
    appUserId: customerInfo.originalAppUserId,
    activeEntitlements: Object.keys(customerInfo.entitlements.active),
    activeSubscriptions: customerInfo.activeSubscriptions,
    proProductActive: (customerInfo.activeSubscriptions ?? []).some(isProProductId),
    pro: pro
      ? {
          entitlement: pro.identifier,
          productId: pro.productIdentifier,
          periodType: pro.periodType,
          isSandbox: pro.isSandbox,
          expires: pro.expirationDate,
          willRenew: pro.willRenew,
        }
      : null,
  };
}

class IAPService {
  private initialized = false;

  isPurchasesEnabled(): boolean {
    return isPurchasesEnabled();
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;

    const Purchases = getPurchasesModule()?.default;
    if (!Purchases) {
      paywallLog('RevenueCat module unavailable', { expoGo: isExpoGo() });
      if (__DEV__ && isExpoGo()) {
        console.warn('RevenueCat is unavailable in Expo Go. Email login still works for UI testing.');
      }
      return;
    }

    if (!isPurchasesEnabled()) {
      paywallLog('RevenueCat disabled: no API key for this platform', { platform: Platform.OS });
      if (__DEV__) {
        console.warn(
          Platform.OS === 'android'
            ? 'RevenueCat skipped on Android — no production goog_ API key (investor/sideload mode).'
            : 'RevenueCat iOS API key is not configured.',
        );
      }
      return;
    }

    const apiKey =
      Platform.OS === 'android' ? REVENUECAT_ANDROID_API_KEY : REVENUECAT_IOS_API_KEY;

    try {
      const { LOG_LEVEL } = getPurchasesModule()!;
      if (__DEV__) {
        await Purchases.setLogLevel(LOG_LEVEL.DEBUG);
      }
      Purchases.configure({ apiKey });
      this.initialized = true;
      paywallLog('RevenueCat configured', { platform: Platform.OS });
    } catch (error) {
      paywallLog('RevenueCat configure FAILED', describeError(error));
      console.error('RevenueCat initialization error:', error);
    }
  }

  async ensurePurchaseReady(): Promise<void> {
    await this.initialize();
    if (!this.initialized) return;

    const Purchases = getPurchasesModule()?.default;
    if (!Purchases) return;

    if (!(await sessionService.hasUser())) {
      await sessionService.initializeUser();
    }

    const userId = await sessionService.getCurrentUserId();
    if ((await Purchases.getAppUserID()) !== userId) {
      await Purchases.logIn(userId);
    }
  }

  async identifyUser(userId: string): Promise<void> {
    try {
      await this.initialize();
      if (!this.initialized) return;
      const Purchases = getPurchasesModule()?.default;
      if (!Purchases) return;
      await Purchases.logIn(userId);
    } catch (error) {
      console.error('RevenueCat identify user error:', error);
    }
  }

  async logOut(): Promise<void> {
    try {
      await this.initialize();
      if (!this.initialized) return;
      const Purchases = getPurchasesModule()?.default;
      if (!Purchases) return;
      await Purchases.logOut();
    } catch (error) {
      console.error('RevenueCat logout error:', error);
    }
  }

  async grantDemoAccess(): Promise<void> {
    await this.cacheProStatus(true);
  }

  private async cacheProStatus(isPro: boolean): Promise<void> {
    const storageKey = await getSubscriptionStorageKey();
    await AsyncStorage.setItem(storageKey, JSON.stringify(isPro));
  }

  private async syncCustomerInfo(): Promise<CustomerInfo | null> {
    try {
      await this.initialize();
      if (!this.initialized) return null;
      const Purchases = getPurchasesModule()?.default;
      if (!Purchases) return null;
      return await Purchases.getCustomerInfo();
    } catch {
      return null;
    }
  }

  async getOfferings(): Promise<PurchasesOffering | null> {
    try {
      await this.ensurePurchaseReady();
      if (!this.initialized) {
        paywallLog('offerings: RevenueCat not initialised');
        return null;
      }
      const Purchases = getPurchasesModule()?.default;
      if (!Purchases) return null;
      const offerings = await Purchases.getOfferings();
      if (!offerings.current) {
        paywallLog('offerings: no current offering', { all: Object.keys(offerings.all) });
      } else {
        paywallLog('offerings: loaded', {
          offering: offerings.current.identifier,
          packages: offerings.current.availablePackages.map((p) => ({
            id: p.identifier,
            product: p.product.identifier,
            price: p.product.priceString,
            intro: p.product.introPrice
              ? `${p.product.introPrice.priceString} for ${p.product.introPrice.periodNumberOfUnits} ${p.product.introPrice.periodUnit}`
              : null,
          })),
        });
      }
      return offerings.current;
    } catch (error) {
      paywallLog('offerings: load FAILED', describeError(error));
      return null;
    }
  }

  async purchasePackage(
    pkg: IAPPackage,
  ): Promise<{ success: boolean; customerInfo?: CustomerInfo; userCancelled?: boolean }> {
    try {
      await this.ensurePurchaseReady();
      if (!this.initialized) {
        throw new Error('Purchases are not configured.');
      }

      const Purchases = getPurchasesModule()?.default;
      if (!Purchases) {
        throw new Error('Purchases are not configured.');
      }

      paywallLog('purchase: start', { product: pkg.product.identifier });
      const { customerInfo } = await Purchases.purchasePackage(pkg);
      let isPro = hasProAccess(customerInfo);
      paywallLog('purchase: store returned', { isPro, ...describeCustomerInfo(customerInfo) });

      if (!isPro) {
        const synced = await this.syncCustomerInfo();
        if (synced) {
          isPro = hasProAccess(synced);
        }
      }

      paywallLog(isPro ? 'purchase: SUCCESS, pro active' : "purchase: completed but no Nayl Pro entitlement or product", {
        product: pkg.product.identifier,
      });

      await this.cacheProStatus(isPro);
      return { success: isPro, customerInfo };
    } catch (error: any) {
      if (error.userCancelled) {
        paywallLog('purchase: cancelled by user', { product: pkg.product.identifier });
        return { success: false, userCancelled: true };
      }
      paywallLog('purchase: ERROR', { product: pkg.product.identifier, ...describeError(error) });

      const { PURCHASES_ERROR_CODE } = getPurchasesModule() ?? {};
      const alreadyOwned =
        error.code === PURCHASES_ERROR_CODE?.PRODUCT_ALREADY_PURCHASED_ERROR ||
        error.code === '6';

      if (alreadyOwned || error.message?.toLowerCase().includes('already')) {
        const synced = await this.syncCustomerInfo();
        if (synced && hasProAccess(synced)) {
          paywallLog('purchase: already owned, pro active after sync', describeCustomerInfo(synced));
          await this.cacheProStatus(true);
          return { success: true, customerInfo: synced };
        }
      }

      const synced = await this.syncCustomerInfo();
      if (synced && hasProAccess(synced)) {
        paywallLog('purchase: errored but pro active after sync', describeCustomerInfo(synced));
        await this.cacheProStatus(true);
        return { success: true, customerInfo: synced };
      }

      console.error('Purchase error:', error);
      throw error;
    }
  }

  async restorePurchases(): Promise<{ success: boolean; customerInfo?: CustomerInfo }> {
    try {
      await this.ensurePurchaseReady();
      if (!this.initialized) {
        return { success: false };
      }
      const Purchases = getPurchasesModule()?.default;
      if (!Purchases) return { success: false };
      paywallLog('restore: start');
      const customerInfo = await Purchases.restorePurchases();
      const isPro = hasProAccess(customerInfo);
      paywallLog('restore: result', { isPro, ...describeCustomerInfo(customerInfo) });
      await this.cacheProStatus(isPro);
      return { success: isPro, customerInfo };
    } catch (error) {
      paywallLog('restore: ERROR', describeError(error));
      return { success: false };
    }
  }

  /**
   * True only when hasProAccess() passes (Nayl Pro / legacy pro entitlement, or an active nayl_pro_* product). Never reads the
   * AsyncStorage cache when purchases are enabled, so stale state can't unlock the app.
   * Offline, the RevenueCat SDK answers from its own on-device CustomerInfo cache.
   */
  async isProUser(): Promise<boolean> {
    if (!isPurchasesEnabled()) {
      try {
        const cached = await AsyncStorage.getItem(await getSubscriptionStorageKey());
        return cached !== null && JSON.parse(cached) === true;
      } catch {
        return false;
      }
    }

    try {
      await this.ensurePurchaseReady();
    } catch (error) {
      // logIn can fail offline; the SDK keeps the last identified user.
      paywallLog('entitlement check: logIn failed, using SDK identity', describeError(error));
    }
    if (!this.initialized) {
      paywallLog('entitlement check: RevenueCat not initialised -> NO access');
      return false;
    }

    try {
      const Purchases = getPurchasesModule()?.default;
      if (!Purchases) return false;
      const customerInfo = await Purchases.getCustomerInfo();
      const isPro = hasProAccess(customerInfo);
      paywallLog(`entitlement check: pro ${isPro ? 'ACTIVE' : 'not active'}`, describeCustomerInfo(customerInfo));
      await this.cacheProStatus(isPro);
      return isPro;
    } catch (error) {
      paywallLog('entitlement check: getCustomerInfo FAILED -> NO access', describeError(error));
      return false;
    }
  }

  /**
   * Whether this user can still get the weekly plan's free trial. Unknown counts as
   * eligible; only an explicit "ineligible" / "no offer" answer hides the trial.
   */
  async isEligibleForIntroOffer(productId: string): Promise<boolean> {
    try {
      const Purchases = getPurchasesModule()?.default;
      if (!this.initialized || !Purchases) return true;
      const result = await Purchases.checkTrialOrIntroductoryPriceEligibility([productId]);
      const status = result[productId]?.status;
      const { INTRO_ELIGIBILITY_STATUS } = Purchases;
      return (
        status !== INTRO_ELIGIBILITY_STATUS.INTRO_ELIGIBILITY_STATUS_INELIGIBLE &&
        status !== INTRO_ELIGIBILITY_STATUS.INTRO_ELIGIBILITY_STATUS_NO_INTRO_OFFER_EXISTS
      );
    } catch {
      return true;
    }
  }
}

export default new IAPService();
