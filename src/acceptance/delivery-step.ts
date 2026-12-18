import {
  type ManagedCheckGatewayDeps,
  runCheckGatewayOnce,
} from '../control/managed/check-gateway.js'
import { evaluateAndQueueMergeForReadyTicket } from '../control/managed/merge-controller.js'

type DeliveryOptions = NonNullable<Parameters<typeof evaluateAndQueueMergeForReadyTicket>[0]>

/** 合成故障回放显式推进两个生产步骤；CI 网关本身不会入队合并。 */
export async function observeThenEvaluateDelivery(
  observation: ManagedCheckGatewayDeps,
  delivery: Omit<DeliveryOptions, 'taskId' | 'now'>,
) {
  const result = await runCheckGatewayOnce(observation)
  if (result.ok && result.value?.status === 'READY') {
    await evaluateAndQueueMergeForReadyTicket({
      ...delivery,
      taskId: result.value.taskId,
      ...(observation.now === undefined ? {} : { now: observation.now }),
    })
  }
  return result
}
