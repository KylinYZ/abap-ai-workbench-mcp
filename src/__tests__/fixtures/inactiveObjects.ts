/**
 * Synthetic offline fixture in the existing ioc:inactiveObjects/entry/ref shape.
 * It is not captured ED1 XML and provides no evidence of ED1 endpoint behavior.
 */
export const syntheticInactiveObjectsXml = `<?xml version="1.0" encoding="UTF-8"?>
<ioc:inactiveObjects xmlns:ioc="http://www.sap.com/adt/activation/inactiveobjects"
                     xmlns:adtcore="http://www.sap.com/adt/core">
  <ioc:entry>
    <ioc:object ioc:user="DEVUSER" ioc:deleted="false">
      <ioc:ref adtcore:uri="/sap/bc/adt/programs/programs/zprog_ok" adtcore:type="PROG/P"
               adtcore:name="ZPROG_OK" adtcore:parentUri="/sap/bc/adt/packages/zpkg"/>
    </ioc:object>
    <ioc:transport ioc:user="DEVUSER" ioc:deleted="false">
      <ioc:ref adtcore:uri="/sap/bc/adt/cts/transportrequests/S4HK900008" adtcore:type="TR/REQUEST"
               adtcore:name="S4HK900008" adtcore:parentUri="/sap/bc/adt/cts/transportrequests"/>
    </ioc:transport>
  </ioc:entry>
  <ioc:entry>
    <ioc:object ioc:user="DEVUSER" ioc:deleted="false">
      <ioc:ref adtcore:uri="/sap/bc/adt/programs/programs/zprog_no_parent" adtcore:type="PROG/P"
               adtcore:name="ZPROG_NO_PARENT"/>
    </ioc:object>
  </ioc:entry>
  <ioc:entry>
    <ioc:object ioc:user="DEVUSER" ioc:deleted="true">
      <ioc:ref adtcore:uri="/sap/bc/adt/programs/programs/zprog_deleted" adtcore:type="PROG/P"
               adtcore:name="ZPROG_DELETED" adtcore:parentUri="/sap/bc/adt/packages/zpkg"/>
    </ioc:object>
  </ioc:entry>
  <ioc:entry>
    <ioc:object ioc:user="OTHERUSER" ioc:deleted="false">
      <ioc:ref adtcore:uri="/sap/bc/adt/programs/programs/zprog_foreign" adtcore:type="PROG/P"
               adtcore:name="ZPROG_FOREIGN" adtcore:parentUri="/sap/bc/adt/packages/zpkg"/>
    </ioc:object>
  </ioc:entry>
  <ioc:entry>
    <ioc:object ioc:deleted="false">
      <ioc:ref adtcore:uri="/sap/bc/adt/programs/programs/zprog_no_owner" adtcore:type="PROG/P"
               adtcore:name="ZPROG_NO_OWNER" adtcore:parentUri="/sap/bc/adt/packages/zpkg"/>
    </ioc:object>
  </ioc:entry>
  <ioc:entry>
    <ioc:transport ioc:user="DEVUSER" ioc:deleted="false">
      <ioc:ref adtcore:uri="/sap/bc/adt/cts/transportrequests/S4HK900009" adtcore:type="TR/REQUEST"
               adtcore:name="S4HK900009" adtcore:parentUri="/sap/bc/adt/cts/transportrequests"/>
    </ioc:transport>
  </ioc:entry>
  <ioc:entry>
    <ioc:object ioc:user="DEVUSER" ioc:deleted="false">
      <ioc:ref adtcore:uri="/sap/bc/adt/functions/groups/zfg_root" adtcore:type="FUGR/F"
               adtcore:name="ZFG_ROOT" adtcore:parentUri="/sap/bc/adt/packages/zpkg"/>
    </ioc:object>
  </ioc:entry>
  <ioc:entry>
    <ioc:object ioc:user="DEVUSER" ioc:deleted="false">
      <ioc:ref adtcore:uri="/sap/bc/adt/functions/groups/zfg_root/includes/lzfg_roottop" adtcore:type="FUGR/I"
               adtcore:name="LZFG_ROOTTOP" adtcore:parentUri="/sap/bc/adt/functions/groups/zfg_root"/>
    </ioc:object>
  </ioc:entry>
</ioc:inactiveObjects>`;
