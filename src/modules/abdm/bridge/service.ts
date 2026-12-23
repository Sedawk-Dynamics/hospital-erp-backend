import { abdmRequest } from "../core/abdm-client"
import { abdmConfig } from "../core/config"
import { toAbdmError } from "../core/errors"
import { bridgeUrlType } from "./validation"

export const updateBridgeURL=async(data:bridgeUrlType)=>{
    try {
        const res=await abdmRequest({
            method:"PATCH",
            url:`${abdmConfig.gatewayURl}/api/hiecm/gateway/v3/bridge/url`,
            headers:{
                "X-CM-ID":"sbx",
            },
            data:{
                url:data.url
            }
        })
        return res;
    } catch (error) {
        throw(toAbdmError(error))
    }
}

