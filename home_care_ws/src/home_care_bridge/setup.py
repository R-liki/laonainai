from setuptools import setup

setup(
    name="home_care_bridge",
    version="1.0.0",
    packages=["home_care_bridge"],
    data_files=[("share/ament_index/resource_index/packages", ["resource/home_care_bridge"]),
                ("share/home_care_bridge", ["package.xml"])],
    install_requires=["setuptools"],
    tests_require=["pytest"],
    entry_points={"console_scripts": ["bridge = home_care_bridge.bridge_node:main", "arm_server = home_care_bridge.arm_server_node:main",
                                      "item_detector = home_care_bridge.item_detector_node:main"]},
)
