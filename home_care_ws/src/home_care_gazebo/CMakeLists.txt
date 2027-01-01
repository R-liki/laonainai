cmake_minimum_required(VERSION 3.8)
project(home_care_gazebo)
find_package(ament_cmake REQUIRED)
install(DIRECTORY config launch maps rviz urdf worlds DESTINATION share/${PROJECT_NAME})
# 老人等 Gazebo 模型(医护工作区模型的只读副本); world 里的 model:// 引用靠 launch 把它加进 GAZEBO_MODEL_PATH
install(DIRECTORY models DESTINATION share/${PROJECT_NAME})
install(PROGRAMS scripts/elder_pose_sim.py DESTINATION lib/${PROJECT_NAME} RENAME elder_pose_sim)
ament_package()
