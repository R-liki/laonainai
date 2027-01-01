"""话题/服务命名的唯一处(文档 §5.4)。第一版消息体统一用 std_msgs/String(JSON)。"""
BRACELET_HEALTH = "/home/bracelet/health"
BAND_COMMAND = "/home/sim/band_command"
HEALTH_ALERT = "/home/health/alert"
HEALTH_STATE = "/home/health/state"
HEALTH_ACK = "/home/health/ack"
VOICE_IN = "/home/voice/in"
VOICE_INTENT = "/home/voice/intent"
VOICE_SAY = "/home/voice/say"
PERSON_STATE = "/home/person/state"
TASK_STATE = "/home/task/state"
NOTIFICATION = "/home/notification"
ARM_STATE = "/home/arm/state"
ARM_TARGET = "/home/arm/target"          # 在线 IK 关节角(JSON)
ARM_STOP = "/home/arm/stop"              # std_msgs/Empty
ITEM_POSE = "/home/detect/item_pose"     # JSON {id,x,y,z,yaw_deg,stamp}(map 系)
ARM_SERVICES = {"grasp": "/home/arm/pick", "place_tray": "/home/arm/place_tray", "safe_pose": "/home/arm/safe_pose"}
EVENT_TOPICS = {"say": VOICE_SAY, "notification": NOTIFICATION, "alert": HEALTH_ALERT, "task": TASK_STATE, "voice_in": VOICE_INTENT}
