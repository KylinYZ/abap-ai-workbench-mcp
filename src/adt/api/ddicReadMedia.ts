import { adtHttpStatus } from '../AdtException.js'
import type { AdtHTTP, RequestOptions } from '../AdtHTTP.js'

export interface DdicReadMedia {
  requestedAccept: string
  contentType?: string
  usedFallback: boolean
}

export async function readDdicDocument(
  h: Pick<AdtHTTP, 'request'>,
  url: string,
  resource: 'dataelements' | 'domains',
  qs: RequestOptions['qs'],
  allowDefaultAccept = false
) {
  const prefix = `application/vnd.sap.adt.${resource}`
  const legacy = `${prefix}.v1+xml`
  const preferred = `${prefix}.v2+xml, ${legacy};q=0.9`
  const request = async (accept: string, usedFallback: boolean) => {
    const response = await h.request(url, { method: 'GET', qs, headers: { Accept: accept } })
    const contentType = Object.entries(response.headers ?? {})
      .find(([name]) => name.toLowerCase() === 'content-type')?.[1]
    const media: DdicReadMedia = {
      requestedAccept: accept,
      ...(typeof contentType === 'string' ? { contentType } : {}),
      usedFallback
    }
    return { body: response.body, media }
  }

  try {
    return await request(preferred, false)
  } catch (error) {
    if (adtHttpStatus(error) !== 406) throw error
    try {
      return await request(legacy, true)
    } catch (legacyError) {
      if (!allowDefaultAccept || adtHttpStatus(legacyError) !== 406) throw legacyError
      // Property reads used the ADT client's default Accept before negotiation.
      return request('*/*', true)
    }
  }
}
