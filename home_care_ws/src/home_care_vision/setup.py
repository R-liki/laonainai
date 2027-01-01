from glob import glob

from setuptools import setup

setup(
    name="home_care_vision",
    version="1.0.0",
    packages=["home_care_vision"],
    data_files=[("share/ament_index/resource_index/packages", ["resource/home_care_vision"]),
                ("share/home_care_vision", ["package.xml"]),
                ("share/home_care_vision/launch", glob("launch/*.launch.py")),
                ("share/home_care_vision/scripts", glob("scripts/*.sh"))],
    install_requires=["setuptools"],  # ultralytics / torch 不写在这里: 单测与假检测器不需要, 目标机再 pip install
    entry_points={"console_scripts": ["vision = home_care_vision.vision_node:main"]},
)
