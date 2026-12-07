import { activate } from '../../adt/api/activate';
import type { AdtHTTP } from '../../adt/AdtHTTP';

export const syntheticMixedActivationXml = `<?xml version="1.0" encoding="UTF-8"?>
<chkl:messages xmlns:chkl="http://www.sap.com/abapxml/checklist">
  <chkl:properties checkExecuted="true" activationExecuted="true"/>
  <msg objDescr="ZGOOD" type="S" line="0"><shortText><txt>Object activated</txt></shortText></msg>
  <msg objDescr="ZINCOMPLETE" type="E" line="12" href="https://backend.test/private">
    <shortText><txt>未定义域或数据类型</txt></shortText>
  </msg>
  <msg objDescr="ZWARN" type="W" line="3"><shortText><txt>Review the warning</txt></shortText></msg>
</chkl:messages>`;

export function parseOfflineActivation(body = syntheticMixedActivationXml) {
  return activate({ request: async () => ({ status: 200, body }) } as unknown as AdtHTTP,
    'ZINCOMPLETE', '/sap/bc/adt/ddic/dataelements/zincomplete', undefined, true);
}
