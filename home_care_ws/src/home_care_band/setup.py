from setuptools import setup

setup(
    name="home_care_band",
    version="1.0.0",
    packages=["home_care_band"],
    data_files=[("share/ament_index/resource_index/packages", ["resource/home_care_band"]),
                ("share/home_care_band", ["package.xml"]),
                ("share/home_care_band/launch", ["launch/band.launch.py"])],
    install_requires=["setuptools"],  # bleak 不写在这里: 单测/假数据源不需要它, 真机在目标机 pip install bleak
    entry_points={"console_scripts": ["band = home_care_band.band_node:main"]},
)
